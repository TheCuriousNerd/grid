// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { makeVRMABlob } from './helpers/vrma-fixture.mjs';
import { makeFBXFile, makeFBXLibraryFile, makeBVHFile } from './helpers/humanoid-motion-fixture.mjs';
import { makeGLBAnimationFile } from './helpers/glb-animation-fixture.mjs';
import { AVATAR_TRACKING_GROUPS, avatarTrackingBoneGroup } from '../shared/avatar-tracking.js';
import { makeMinimalVRMBlob } from './helpers/vrm-fixture.mjs';
import { loadEmoteClip, validateEmoteBlob, builtinEmoteClip } from '../src/modules/core/presence/AvatarEmoteClip.js';
import { AvatarEmotes } from '../src/modules/core/presence/AvatarEmotes.js';
import { VRMAvatarPhysics } from '../src/modules/core/assets/VRMAvatarControls.js';
import { parseModelAsset, createModelAssetEmoteLayer, getModelAssetBuiltinEmoteClip, getModelAssetHumanoidBones, getModelAssetExpressionManager, disposeModelAsset } from '../src/modules/core/assets/ModelAssetLoader.js';
import { BUILTIN_EMOTES, SIT_POSES, EMOTE_LIBRARY_LIMIT, normalizeAvatarPhysics, normalizeEmoteFrame, normalizeEmoteOptions, normalizeEmoteParameters, parseEmoteCommand } from '../shared/avatar-emotes.js';
import { ChatPanel } from '../src/modules/core/ui/ChatPanel.js';
globalThis.ProgressEvent ||= class {};

test('posture emotes default to full body, Sit holds, and pose choices are bounded', async () => {
    const h = harness();
    try {
        for (const id of ['sit', 'ragdoll']) {
            assert.equal(h.emotes.getParameters(id).body, 'full');
            assert.deepEqual(parseEmoteCommand('/' + id), { type: 'play', id });
        }
        assert.equal(h.emotes.getParameters('sit').holdLastFrame, true);
        assert.equal(normalizeEmoteParameters('sit', { sitPose: 'unsafe' }).sitPose, 'cross-legged');
        assert.equal(normalizeEmoteParameters('wave', { sitPose: 'kneel' }).sitPose, undefined);
        await h.emotes.play('sit'); h.advance(3000);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(h.emotes.status().holding, true);
        assert.ok(h.emotes.frame.hips[1] < -0.5);
        h.emotes.setParameters('sit', { sitPose: 'kneel' }); h.advance(100);
        assert.equal(h.emotes.frame.emote.parameters.sitPose, 'kneel');
        assert.deepEqual(h.sent.at(-1)[2].frame, h.emotes.frame);
        h.modules.get('core.scene').velocity.x = 6; h.advance();
        assert.equal(h.emotes.getFrame(), null, 'movement stands back up');
        h.modules.get('core.scene').velocity.x = 0;
        await h.emotes.play('ragdoll'); h.advance(5700);
        assert.equal(h.emotes.status().holding, true, 'ragdoll remains collapsed until stopped');
        h.emotes.stop(); assert.equal(h.emotes.getFrame(), null);
        h.emotes.destroy();
        const next = new AvatarEmotes(h.grid, null, h.now);
        assert.equal(next.getParameters('sit').sitPose, 'kneel');
        assert.equal(next.getParameters('ragdoll').holdLastFrame, true);
        next.destroy();
    } finally { h.emotes.destroy(); }
});

test('legacy global upper-body preferences do not disable newly added floor emotes', () => {
    const h = harness({ emoteOptions: { body: 'upper', holdLastFrame: false } });
    try {
        for (const id of ['sit', 'ragdoll']) {
            assert.equal(h.emotes.getParameters(id).body, 'full');
            assert.equal(h.emotes.getParameters(id).holdLastFrame, true);
        }
        assert.equal(h.emotes.getParameters('wave').body, 'upper');
    } finally { h.emotes.destroy(); }
});

for (const legacy of [false, true]) test(`VRM ${legacy ? 0 : 1} floor postures fit the rig and release every owned bone`, async () => {
    const model = await parseModelAsset(makeMinimalVRMBlob({ hierarchy: true, legacy }), { name: 'test.vrm' });
    const layer = createModelAssetEmoteLayer(model), bones = new Map(getModelAssetHumanoidBones(model).map(({ name, node }) => [name, node]));
    const point = name => bones.get(name).getWorldPosition(new THREE.Vector3());
    const before = [...bones.values()].map(node => ({ q: node.quaternion.toArray(), p: node.position.toArray() }));
    const upright = point('head').y;
    try {
        const knees = [];
        for (const [id, options] of [...SIT_POSES.map(([sitPose]) => ['sit', { sitPose }]), ['ragdoll', {}]]) {
            const clip = getModelAssetBuiltinEmoteClip(model, id);
            const frame = { ...clip.sample(id === 'sit' ? clip.duration : 2.5, 'full', options), id, label: id, weight: 1, body: 'full' };
            assert.deepEqual([...bones.values()].map(node => ({ q: node.quaternion.toArray(), p: node.position.toArray() })), before, 'fitting cannot change a live pose');
            assert.ok(normalizeEmoteFrame(frame));
            for (let i = 0; i < 90; i++) { layer.restore(); layer.apply(frame, 1 / 60); }
            model.updateMatrixWorld(true);
            assert.ok(point('head').y < upright - 0.25, `${id} ${options.sitPose} lowers the body`);
            for (const name of ['head', 'hips', 'leftFoot', 'rightFoot', 'leftLowerLeg', 'rightLowerLeg', 'leftHand', 'rightHand']) {
                assert.ok(point(name).y >= -0.01, `${options.sitPose || id} ${name} clears the floor`);
            }
            if (options.sitPose === 'cross-legged') {
                const left = point('leftUpperLeg').sub(point('rightUpperLeg')).normalize();
                assert.ok(point('hips').y < 0.12, 'the pelvis settles onto its seat instead of perching above the feet');
                assert.ok(point('hips').y - Math.min(point('leftFoot').y, point('rightFoot').y) < 0.065,
                    'crossed feet and pelvis share the seated support level');
                for (const [side, sign] of [['left', 1], ['right', -1]]) {
                    const outward = left.clone().multiplyScalar(sign), knee = point(`${side}LowerLeg`), hip = point(`${side}UpperLeg`);
                    assert.ok(knee.clone().sub(hip).dot(outward) > 0.2, 'hips turn out and knees open to the sides');
                    assert.ok(knee.y - hip.y > 0.02, 'thighs rest upwards from the seat rather than dangling down');
                    assert.ok(point(`${side}Foot`).sub(knee).dot(outward) < -0.3, 'shins fold in across the body');
                }
            }
            if (options.sitPose === 'legs-forward') {
                for (const side of ['left', 'right']) {
                    const toes = new THREE.Vector3(0, 0, legacy ? -1 : 1).applyQuaternion(bones.get(`${side}Foot`).getWorldQuaternion(new THREE.Quaternion()));
                    assert.ok(toes.y > 0.95, 'relaxed toes point skyward with legs straight out');
                }
            }
            if (id === 'sit') knees.push(point('leftLowerLeg').clone().sub(point('hips')).toArray());
            else assert.ok(Math.abs(point('head').y - point('hips').y) < 0.35, 'ragdoll is lying down');
            layer.restore();
        }
        assert.equal(new Set(knees.map(p => p.map(n => n.toFixed(2)).join(','))).size, 4, 'all sitting poses are distinct');
        for (let i = 0; i < 90; i++) { layer.restore(); layer.apply(null, 1 / 60); }
        layer.restore();
        assert.equal(layer.fullBody, false);
        assert.deepEqual([...bones.values()].map(node => ({ q: node.quaternion.toArray(), p: node.position.toArray() })), before);
        const ragdoll = builtinEmoteClip('ragdoll');
        const initial = ragdoll.sample(0), fallen = ragdoll.sample(ragdoll.duration);
        assert.ok(fallen.hips[1] < -0.4, 'gravity lowers the pelvis');
        const restarts = ragdoll.sample(0);
        assert.deepEqual(restarts, initial, 'replaying resets the physical world');
        assert.notDeepEqual(fallen.bones, initial.bones, 'joint motion is simulated');
        assert.deepEqual(ragdoll.sample(ragdoll.duration), fallen, 'seeking forward returns the same physical timeline');
        fallen.bones[0][1][0] = 100;
        assert.ok(normalizeEmoteFrame({ ...ragdoll.sample(ragdoll.duration), id: 'ragdoll', label: 'Ragdoll', weight: 1 }), 'callers cannot mutate cached physics poses');
        ragdoll.dispose();
    } finally { layer.restore(); disposeModelAsset(model); }
});

test('new profiles and older storage records use default emote options', () => {
    for (const value of [null, undefined, false, '', 42]) assert.deepEqual(normalizeEmoteOptions(value),
        { faceBlend: 1, preview: false });
    assert.equal(normalizeEmoteParameters('bow', { bowDepth: 200 }).bowDepth, 90);
    assert.equal(normalizeEmoteParameters('bow', { bowDepth: -3 }).bowDepth, 0);
    assert.equal(normalizeEmoteParameters('wave', { bowDepth: 90, faceBlend: 0 }).bowDepth, undefined);
    assert.equal(normalizeEmoteOptions({ faceBlend: -2 }).faceBlend, 0);
    assert.equal(normalizeEmoteOptions({ faceBlend: NaN }).faceBlend, 1);
});

test('VRMA import retargets canonical rotations/expressions and keeps full-body translation in place', async () => {
    const clip = await loadEmoteClip(makeVRMABlob());
    assert.equal(clip.duration, 2);
    const upper = clip.sample(1), full = clip.sample(1, 'full');
    assert.equal(upper.hips, null);
    assert.ok(Math.abs(full.hips[1] + 0.3) < 1e-6); assert.deepEqual([full.hips[0], full.hips[2]], [0, 0]);
    assert.ok(Math.abs(upper.bones[0][1][0] - Math.sin(Math.PI / 8)) < 1e-6);
    assert.ok(Math.abs(upper.expressions[0][1] - 0.7) < 1e-6);
});

for (const [label, mutate] of [
    ['external resources', doc => { doc.buffers[0].uri = 'https://example.com/animation.bin'; }],
    ['embedded URI in extras', doc => { doc.extras = { uri: 'file:///private/file' }; }],
    ['models', doc => { doc.meshes = [{}]; }],
    ['cycle', doc => { doc.nodes[2].children = [0]; }],
    ['multiple parents', doc => { doc.nodes[3].children = [2]; }],
    ['large accessor', doc => { doc.accessors[0].count = 1e9; }],
    ['out-of-range buffer', doc => { doc.bufferViews[0].byteLength = 9999; }],
    ['cubic tangents', doc => { doc.animations[0].samplers[0].interpolation = 'CUBICSPLINE'; }],
    ['extra animations', doc => { doc.animations.push(doc.animations[0]); }]
]) test(`VRMA refuses ${label} before parsing`, async () => {
    await assert.rejects(validateEmoteBlob(makeVRMABlob(mutate)));
});
test('VRMA rejects nonfinite and overlong animation keyframes', async () => {
    await assert.rejects(loadEmoteClip(makeVRMABlob((doc, bytes) => { bytes[1] = NaN; })));
    await assert.rejects(loadEmoteClip(makeVRMABlob((doc, bytes) => { bytes[2] = 61; })));
});

for (const legacy of [false, true]) test(`VRM ${legacy ? 0 : 1} emotes preserve legs, blend out and restore locomotion`, async () => {
    const model = await parseModelAsset(makeMinimalVRMBlob({ hierarchy: true, legacy }), { name: 'test.vrm' });
    const mixer = new THREE.AnimationMixer(model), action = mixer.clipAction(model.animations.find(c => c.name.endsWith('/ Idle'))).play();
    const layer = createModelAssetEmoteLayer(model), bones = new Map(getModelAssetHumanoidBones(model).map(({ name, node }) => [name, node]));
    try {
        mixer.update(0.5);
        const legs = bones.get('leftUpperLeg').quaternion.clone(), arm = bones.get('leftUpperArm').quaternion.clone();
        const pose = builtinEmoteClip('wave').sample(1.125);
        const frame = { ...pose, id: 'wave', weight: 1, body: 'upper' };
        for (let i = 0; i < 60; i++) { layer.restore(); layer.apply(frame, 1 / 60); }
        model.updateMatrixWorld(true);
        const point = name => bones.get(name).getWorldPosition(new THREE.Vector3());
        const elbow = point('rightLowerArm'), wrist = point('rightHand'), shoulder = point('rightUpperArm');
        const flexion = elbow.clone().sub(shoulder).angleTo(wrist.clone().sub(elbow));
        assert.ok(elbow.y < shoulder.y, 'wave keeps the elbow below the shoulder');
        assert.ok(wrist.y > point('head').y - 0.2 && wrist.y < point('head').y + 0.1, 'hand sits beside the face');
        assert.ok(flexion > Math.PI / 2 && flexion < Math.PI * 0.8, 'elbow is visibly bent');
        const palm = new THREE.Vector3(0, -1, 0).applyQuaternion(bones.get('rightHand').getWorldQuaternion(new THREE.Quaternion()));
        assert.ok(palm.z > 0.9, 'palm faces forwards rather than sideways');
        assert.ok(bones.get('leftUpperLeg').quaternion.angleTo(legs) < 1e-7);
        assert.ok(bones.get('leftUpperArm').quaternion.angleTo(arm) < 1e-7, 'unanimated arm remains under the base owner');
        const raised = bones.get('rightUpperArm').quaternion.clone();
        layer.restore(); layer.apply({ ...builtinEmoteClip('nod').sample(0.3), id: 'nod', weight: 1, body: 'upper' }, 1 / 60);
        assert.ok(bones.get('rightUpperArm').quaternion.angleTo(raised) < 0.8, 'a replacement fades the previously owned arm');
        for (let i = 0; i < 60; i++) { layer.restore(); layer.apply(null, 1 / 60); }
        layer.restore();
        assert.equal(layer.base.size, 0); assert.ok(layer.weight < 0.001);
        assert.ok(bones.get('leftUpperLeg').quaternion.angleTo(legs) < 1e-7);
        const raw = [...bones.values()].map(node => node.quaternion.toArray());
        const thinking = getModelAssetBuiltinEmoteClip(model, 'think');
        assert.deepEqual([...bones.values()].map(node => node.quaternion.toArray()), raw, 'baking thinking does not disturb the live rig');
        for (let i = 0; i < 60; i++) { layer.restore(); layer.apply({ ...thinking.sample(1), id: 'think', weight: 1, body: 'upper' }, 1 / 60); }
        model.updateMatrixWorld(true);
        assert.ok(point('rightHand').distanceTo(point('head')) < 0.22, 'thinking fits the hand to the chin');
        layer.restore();
        const feet = ['leftFoot', 'rightFoot'].map(point);
        const deepBow = builtinEmoteClip('bow').sample(1.5, 'upper', { bowDepth: 90 });
        for (let i = 0; i < 60; i++) { layer.restore(); layer.apply({ ...deepBow, id: 'bow', weight: 1, body: 'upper' }, 1 / 60); }
        model.updateMatrixWorld(true);
        const torso = point('head').sub(point('spine')).normalize();
        assert.ok(torso.z > 0.98 && Math.abs(torso.y) < 0.1, '90 degree bow folds the torso forward');
        for (const side of ['left', 'right']) {
            const arm = point(`${side}Hand`).sub(point(`${side}UpperArm`)).normalize();
            assert.ok(arm.dot(torso) < -0.95, 'arms stay alongside the bowed torso instead of reaching down');
        }
        for (const [i, name] of ['leftFoot', 'rightFoot'].entries()) assert.ok(point(name).distanceTo(feet[i]) < 1e-6, 'bow leaves the planted legs alone');
        layer.restore();
        for (const entry of BUILTIN_EMOTES) {
            const clip = getModelAssetBuiltinEmoteClip(model, entry.id) || builtinEmoteClip(entry.id);
            for (const time of [0, clip.duration / 2, clip.duration]) assert.ok(normalizeEmoteFrame({ ...clip.sample(time), id: entry.id, label: entry.label, weight: 1 }));
        }
    } finally { layer.restore(); action.stop(); mixer.uncacheRoot(model); disposeModelAsset(model); }
});

for (const legacy of [false, true]) test(`VRM ${legacy ? 0 : 1} Bow keeps hands at the sides at shallow and deep angles`, async () => {
    const model = await parseModelAsset(makeMinimalVRMBlob({ hierarchy: true, legacy }), { name: 'test.vrm' });
    const layer = createModelAssetEmoteLayer(model), bones = new Map(getModelAssetHumanoidBones(model).map(({ name, node }) => [name, node]));
    const point = name => bones.get(name).getWorldPosition(new THREE.Vector3());
    try {
        for (const depth of [0, 25, 40, 60, 90]) {
            const frame = { ...builtinEmoteClip('bow').sample(1.2, 'upper', { bowDepth: depth }), id: 'bow', weight: 1, body: 'upper' };
            for (let i = 0; i < 90; i++) {
                layer.restore();
                // Incoming wrist tracking must not turn the hands into a reach.
                for (const side of ['left', 'right']) bones.get(`${side}Hand`).quaternion.setFromEuler(new THREE.Euler(0.7, 0.4, 0.2));
                layer.apply(frame, 1 / 60);
            }
            model.updateMatrixWorld(true);
            const torso = point('head').sub(point('spine')).normalize();
            for (const side of ['left', 'right']) {
                const arm = point(`${side}Hand`).sub(point(`${side}UpperArm`)).normalize();
                assert.ok(arm.dot(torso) < -0.95, `${depth}° ${side} arm follows the torso`);
                assert.ok(bones.get(`${side}Hand`).quaternion.angleTo(new THREE.Quaternion()) < 0.001, 'wrist stays neutral while bow owns the arms');
            }
        }
    } finally { layer.restore(); disposeModelAsset(model); }
});

test('head gestures settle smoothly at loop boundaries and nodding completes quickly', () => {
    assert.ok(builtinEmoteClip('nod').duration <= 1.2);
    assert.equal(builtinEmoteClip('shake').duration, 2);
    for (const id of ['nod', 'shake']) {
        const clip = builtinEmoteClip(id), epsilon = 0.0001;
        const head = time => new THREE.Quaternion().fromArray(clip.sample(time).bones.find(([name]) => name === 'head')[1]);
        assert.ok(head(0).angleTo(head(clip.duration)) < 1e-7, 'loop closes');
        assert.ok(head(0).angleTo(head(epsilon)) / epsilon < 0.01, 'starts with near-zero angular speed');
        assert.ok(head(clip.duration - epsilon).angleTo(head(clip.duration)) / epsilon < 0.01, 'finishes with near-zero angular speed');
        assert.ok(head(clip.duration * 0.3).angleTo(head(clip.duration * 0.7)) > 0.2, 'gesture has a visible excursion');
    }
});

for (const legacy of [false, true]) test(`VRM ${legacy ? 0 : 1} Thinking keeps the index tip in front of the chin throughout its loop`, async () => {
    const model = await parseModelAsset(makeMinimalVRMBlob({ hierarchy: true, legacy, fingers: true }), { name: 'test.vrm' });
    const layer = createModelAssetEmoteLayer(model), bones = new Map(getModelAssetHumanoidBones(model).map(({ name, node }) => [name, node]));
    try {
        const clip = getModelAssetBuiltinEmoteClip(model, 'think');
        const point = name => bones.get(name).getWorldPosition(new THREE.Vector3());
        for (const t of [0, 1, 2, 3, 4, 5, 6]) {
            for (let i = 0; i < 60; i++) { layer.restore(); layer.apply({ ...clip.sample(t), id: 'think', weight: 1, body: 'upper' }, 1 / 60); }
            model.updateMatrixWorld(true);
            const tip = point('rightIndexDistal');
            tip.addScaledVector(tip.clone().sub(point('rightIndexIntermediate')), 0.75).sub(point('head'));
            assert.ok(tip.z > 0.13 && tip.z < 0.18, `finger clears the face: ${tip.toArray()}`);
            assert.ok(tip.y < -0.02 && tip.y > -0.06, 'finger rests below the mouth');
            assert.ok(Math.abs(tip.x) < 0.02, 'finger stays near the chin center');
        }
    } finally { layer.restore(); disposeModelAsset(model); }
});

test('physics scales authored values, retains colliders, resets momentum, and restores defaults on teardown', () => {
    let resets = 0;
    const colliders = [{ colliders: [{}, {}] }];
    const joint = { settings: { stiffness: 2, gravityPower: 0.4, dragForce: 0.6 }, colliderGroups: colliders };
    const manager = { joints: new Set([joint]), reset() { resets++; } }, vrm = { springBoneManager: manager };
    const physics = new VRMAvatarPhysics(vrm);
    physics.set({ enabled: false, collisions: false, stiffness: 2, gravity: 0, damping: 2 });
    assert.equal(vrm.springBoneManager, undefined); assert.equal(joint.settings.stiffness, 4); assert.equal(joint.settings.dragForce, 1);
    assert.equal(joint.settings.gravityPower, 0); assert.deepEqual(joint.colliderGroups, []);
    physics.set({}); assert.equal(vrm.springBoneManager, manager); assert.equal(joint.colliderGroups, colliders); assert.equal(resets, 2);
    physics.set({}); assert.equal(resets, 2, 'unchanged per-frame settings do not reset springs');
    physics.set({ stiffness: 3 }); physics.dispose(); assert.equal(joint.settings.stiffness, 2);
    assert.equal(physics.status().colliders, 2);
    assert.deepEqual(normalizeAvatarPhysics({ stiffness: NaN, gravity: Infinity, damping: -1 }), { enabled: true, collisions: true, stiffness: 1, gravity: 1, damping: 0 });
});

function harness(initial = {}) {
    let time = 1000;
    const records = new Map(Object.entries(initial)), handlers = new Map(), events = new Map(), sent = [], notices = [];
    const modules = new Map();
    const grid = { storage: { get: k => records.get(k), set: (k, v) => records.set(k, structuredClone(v)) },
        modules: { get: id => modules.get(id), on: (event, cb) => { const list = events.get(event) || []; list.push(cb); events.set(event, list); }, emit() {} }, hooks: { register() {} } };
    modules.set('core.presence', { manager: { selfAvatar: { _avatarLease: {}, _avatarModelKey: 'avatar-a' } }, api: { isColocated: () => true } });
    modules.set('core.scene', { walkMode: true, walkGrounded: true, velocity: new THREE.Vector3() });
    modules.set('core.spaces', { api: { getContext: () => ({ type: 'plaza' }) } });
    modules.set('core.network', { api: { chat: { getActiveRoomId: () => 'layer--1' }, getPeers: () => [{ id: 'peer', publicKey: 'peer-key' }],
        on: (name, cb) => handlers.set(name, cb), off: (name, cb) => { if (handlers.get(name) === cb) handlers.delete(name); },
        getConnectionStatus: () => 'connected', sendSignedToPeer: async (...args) => { sent.push(args); } } });
    const emotes = new AvatarEmotes(grid, null, () => time);
    const advance = (ms = 100) => { time += ms; emotes.update(); };
    return { grid, emotes, modules, events, sent, handlers, records, notices, advance, now: () => time };
}

function importStore(h) {
    const files = new Map(), writes = [];
    h.modules.set('core.inventory', { api: { addFile: async file => {
        const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))].map(n => n.toString(16).padStart(2, '0')).join('');
        files.set(hash, new Blob([file])); writes.push(file.name); return { hash };
    } } });
    h.modules.set('core.storage', { api: { loadBlob: async hash => files.get(hash) } });
    return { files, writes };
}

function spaceEmotePolicy(h) {
    const component = { type: 'space-users', enabled: true, properties: {} };
    Object.assign(h.modules.get('core.spaces').api, { getActiveLayer: () => -1, getSpaceComponents: () => [component] });
    const refresh = () => { for (const cb of h.events.get('space:components-changed') || []) cb({ layerId: -1 }); };
    return { component, properties: component.properties, refresh };
}

test('space emote toggles independently block all local entry points and stop current playback without changing the library', async () => {
    const h = harness(); importStore(h);
    const { properties, refresh } = spaceEmotePolicy(h);
    const entry = await h.emotes.importFile(new File([makeVRMABlob()], 'My dance.vrma'));
    h.emotes.setCommand('wave', 'hello'); h.emotes.setCommand(entry.id, 'wave');
    h.emotes.setParameters(entry.id, { loop: true, speed: 1.5 });
    const saved = structuredClone([...h.records]);
    await h.emotes.play(entry.id); h.advance();
    assert.equal(h.emotes.getFrame().emote.type, 'custom');
    properties.blockCustomAnimations = true;
    assert.equal(h.emotes.getFrame(), null, 'rendering checks the rule even before its change event');
    refresh(); assert.equal(h.emotes.active, null);
    let reads = 0;
    h.modules.get('core.storage').api.loadBlob = () => { reads++; throw new Error('must not load'); };
    for (const id of [entry.id, entry.label, h.emotes.resolveCommand('/wave').id]) {
        for (const preview of [false, true]) await assert.rejects(h.emotes.play(id, { preview }), /Custom animations are blocked/);
    }
    assert.equal(reads, 0);
    await h.emotes.play(h.emotes.resolveCommand('/hello').id, { loop: true }); h.advance();
    assert.equal(h.emotes.getFrame().emote.type, 'builtin', 'command aliases do not determine the animation category');
    properties.blockBuiltinEmotes = true; refresh(); assert.equal(h.emotes.active, null);
    await assert.rejects(h.emotes.play('wave', { preview: true }), /Built-in emotes are blocked/);
    properties.blockCustomAnimations = false; refresh();
    await h.emotes.play(entry.id, { preview: true }); h.advance(); assert.ok(h.emotes.getFrame());
    await assert.rejects(h.emotes.play('nod'), /Built-in emotes are blocked/);
    assert.deepEqual(h.emotes.resolveCommand('/me waves'), { type: 'action', text: 'waves' });
    assert.deepEqual([...h.records], saved, 'space rules do not edit stored files, commands, or preferences');
    properties.blockBuiltinEmotes = false; refresh(); await h.emotes.play('wave');
    h.emotes.destroy();
});

test('changing space policy cancels a pending custom load even when the block is lifted before it finishes', async () => {
    const h = harness(), { files } = importStore(h), { properties, refresh } = spaceEmotePolicy(h);
    const entry = await h.emotes.importFile(new File([makeVRMABlob()], 'My dance.vrma'));
    h.emotes.clipCache.clear();
    let finish;
    h.modules.get('core.storage').api.loadBlob = () => new Promise(resolve => { finish = resolve; });
    const playing = h.emotes.play(entry.id);
    assert.equal(h.emotes.status().loading, true);
    properties.blockCustomAnimations = true; refresh();
    assert.equal(h.emotes.status().loading, false);
    properties.blockCustomAnimations = false; refresh();
    finish(files.get(entry.hash)); await playing;
    assert.equal(h.emotes.status().playing, null); assert.equal(h.emotes.getFrame(), null);
    h.emotes.destroy();
});

test('playback rechecks policy after asynchronous loading even without a change event', async () => {
    const h = harness(), { files } = importStore(h), { properties } = spaceEmotePolicy(h);
    const entry = await h.emotes.importFile(new File([makeVRMABlob()], 'My dance.vrma'));
    h.emotes.clipCache.clear();
    let finish;
    h.modules.get('core.storage').api.loadBlob = () => new Promise(resolve => { finish = resolve; });
    const playing = h.emotes.play(entry.id);
    properties.blockCustomAnimations = true; finish(files.get(entry.hash));
    await assert.rejects(playing, /Custom animations are blocked/);
    assert.equal(h.emotes.status().playing, null); assert.equal(h.emotes.status().loading, false);
    h.emotes.destroy();
});

test('blocking a pending import preserves an allowed current gesture, and blocking the gesture preserves an allowed pending import', async () => {
    for (const blocked of ['blockCustomAnimations', 'blockBuiltinEmotes']) {
        const h = harness(), { files } = importStore(h), { properties, refresh } = spaceEmotePolicy(h);
        const entry = await h.emotes.importFile(new File([makeVRMABlob()], 'My dance.vrma'));
        await h.emotes.play('wave', { loop: true }); h.advance(); h.emotes.clipCache.clear();
        let finish;
        h.modules.get('core.storage').api.loadBlob = () => new Promise(resolve => { finish = resolve; });
        const playing = h.emotes.play(entry.id);
        properties[blocked] = true; refresh();
        const blocksImport = blocked === 'blockCustomAnimations';
        assert.equal(h.emotes.active?.id || null, blocksImport ? 'wave' : null);
        assert.equal(h.emotes.status().loading, !blocksImport);
        finish(files.get(entry.hash)); await playing;
        assert.equal(h.emotes.active?.id, blocksImport ? 'wave' : entry.id);
        h.emotes.destroy();
    }
});

test('custom slash commands rebind built-ins and imports, persist, and reset independently of animation settings', async () => {
    const h = harness(); importStore(h);
    const entry = await h.emotes.importFile(new File([makeVRMABlob()], 'My dance.vrma'));
    h.emotes.setCommand(entry.id, ' /Dance_1 ');
    assert.deepEqual(h.emotes.resolveCommand('/DANCE_1'), { type: 'play', id: entry.id });
    assert.equal(h.emotes.resolveCommand('/dance_1 extra'), null);
    h.emotes.setCommand('wave', '/hello'); h.emotes.setCommand(entry.id, '/wave');
    assert.deepEqual(h.emotes.resolveCommand('/hello'), { type: 'play', id: 'wave' });
    assert.deepEqual(h.emotes.resolveCommand('/wave'), { type: 'play', id: entry.id });
    assert.equal(h.emotes.resolveCommand('/dance_1'), null);
    h.emotes.setParameters(entry.id, { speed: 1.5 }); h.emotes.setOptions({ faceBlend: 0.4, preview: true });
    h.emotes.rename(entry.id, 'Renamed dance'); h.emotes.destroy();
    const next = new AvatarEmotes(h.grid, null, h.now);
    try {
        assert.equal(next.list().find(item => item.id === entry.id).command, 'wave');
        assert.deepEqual(next.resolveCommand('/wave'), { type: 'play', id: entry.id });
        assert.throws(() => next.resetCommand('wave'), /already assigned to Renamed dance/);
        assert.equal(next.getCommand('wave'), 'hello', 'a conflicting reset changes nothing');
        next.resetCommand(entry.id); next.resetCommand('wave');
        assert.equal(next.getCommand(entry.id), ''); assert.equal(next.getCommand('wave'), 'wave');
        next.setCommand('wave', ''); assert.equal(next.resolveCommand('/wave'), null);
        assert.deepEqual(next.resolveCommand('/emote Wave'), { type: 'play', id: 'Wave' });
        next.setCommand(entry.id, 'dance'); next.resetCommands();
        assert.equal(next.resolveCommand('/dance'), null);
        assert.deepEqual(next.resolveCommand('/wave'), { type: 'play', id: 'wave' });
        assert.equal(next.list().at(-1).label, 'Renamed dance');
        assert.equal(next.getParameters(entry.id).speed, 1.5);
        assert.deepEqual(next.options, { faceBlend: 0.4, preview: true });
    } finally { next.destroy(); }
});

test('slash command validation and failed saves preserve bindings and protect chat controls and thinking aliases', () => {
    const h = harness();
    for (const value of ['me', '/EMOTE', 'emotes', 'stopemote', 'two words', '//wave', '1wave', 'a'.repeat(33), {}, null]) {
        assert.throws(() => h.emotes.setCommand('wave', value));
        assert.equal(h.emotes.getCommand('wave'), 'wave');
    }
    assert.throws(() => h.emotes.setCommand('wave', 'nod'), /already assigned/);
    assert.throws(() => h.emotes.setCommand('wave', 'thinking'), /already assigned/);
    h.emotes.setCommand('think', 'ponder'); h.emotes.setCommand('wave', 'thinking');
    assert.deepEqual(h.emotes.resolveCommand('/thinking'), { type: 'play', id: 'wave' });
    assert.equal(h.emotes.resolveCommand('/think'), null);
    assert.throws(() => h.emotes.resetCommand('think'), /already assigned/);
    h.emotes.resetCommands();
    assert.deepEqual(h.emotes.resolveCommand('/thinking'), { type: 'play', id: 'think' });
    h.grid.storage.set = () => false;
    assert.throws(() => h.emotes.setCommand('wave', 'hello'), /Could not save/);
    assert.deepEqual(h.emotes.resolveCommand('/wave'), { type: 'play', id: 'wave' });
    assert.equal(h.emotes.resolveCommand('/hello'), null);
    assert.deepEqual(h.emotes.resolveCommand('/me smiles'), { type: 'action', text: 'smiles' });
    assert.deepEqual(h.emotes.resolveCommand('/emote stop'), { type: 'stop' });
    h.emotes.destroy();
});

test('old preferences retain defaults and invalid stored command names cannot replace reserved chat actions', () => {
    const legacy = harness({ emotePreferences: { version: 1, global: { faceBlend: 0.5 }, parameters: {} } });
    assert.deepEqual(legacy.emotes.resolveCommand('/wave'), { type: 'play', id: 'wave' }); legacy.emotes.destroy();
    const h = harness({ emotePreferences: { version: 1, commands: { wave: 'me', bow: 'two words', cheer: {}, shake: 'hello', nod: 'hello' } } });
    assert.deepEqual(h.emotes.resolveCommand('/me waves'), { type: 'action', text: 'waves' });
    assert.equal(h.emotes.list().filter(entry => entry.command === 'hello').length, 1);
    assert.equal(h.emotes.getCommand('wave'), 'wave'); assert.equal(h.emotes.getCommand('bow'), 'bow');
    h.emotes.destroy();
});

test('emote streaming is bounded, current-space only, stops on movement, and previews remain local', async () => {
    const h = harness();
    await h.emotes.play('wave'); h.advance(); await Promise.resolve();
    assert.equal(h.sent.length, 1); assert.equal(h.sent[0][1], 'avatar-emote'); assert.equal(h.sent[0][2].roomId, 'layer--1');
    assert.ok(normalizeEmoteFrame(h.sent[0][2].frame));
    h.emotes.stop(); await Promise.resolve(); await Promise.resolve();
    h.sent.length = 0;
    await h.emotes.play('wave', { preview: true, loop: true }); h.advance(4000);
    assert.ok(h.emotes.frame); assert.equal(h.sent.length, 0);
    h.emotes.setParameters('wave', { speed: 2 });
    assert.equal(h.emotes.active.options.speed, 2, 'speed updates current playback');
    assert.equal(h.emotes.active.options.preview, true, 'a speed edit keeps the active preview private');
    await h.emotes.play('bow', { preview: true, speed: 1 }); h.advance(1500);
    const shallow = new THREE.Quaternion().fromArray(h.emotes.frame.bones.find(([name]) => name === 'spine')[1]);
    h.emotes.setParameters('bow', { bowDepth: 90 }); h.advance(0);
    const deep = new THREE.Quaternion().fromArray(h.emotes.frame.bones.find(([name]) => name === 'spine')[1]);
    assert.ok(shallow.angleTo(deep) > 1, 'depth slider updates the currently playing bow');
    assert.equal(h.records.get('emotePreferences').parameters.bow.bowDepth, 90, 'bow depth is saved only for Bow');
    await h.emotes.play('wave', { body: 'full', preview: true });
    h.modules.get('core.scene').velocity.x = 6; h.advance(); assert.equal(h.emotes.active, null);
    await h.emotes.play('wave', { preview: true }); h.advance(); assert.ok(h.emotes.active, 'upper body keeps moving');
    for (const cb of h.events.get('context:changed')) cb(); assert.equal(h.emotes.getFrame(), null);
    h.emotes.destroy(); h.emotes.destroy(); assert.equal(h.handlers.size, 0);
});

test('hold last frame clamps imported poses without fading and keeps peers updated until stopped', async () => {
    const h = harness(); importStore(h);
    let notifications = 0;
    h.grid.modules.emit = event => { if (event === 'avatar:emotes-changed') notifications++; };
    const entry = await h.emotes.importFile(new File([makeVRMABlob((doc, binary) => {
        binary.set([0.70710678, 0, 0, 0.70710678], 11);
        binary.set([0, 0.2, 0], 21);
        binary.set([0.6, 0, 0], 30);
    })], 'Lie down.vrma'));
    h.emotes.setParameters(entry.id, { body: 'full', holdLastFrame: true });
    assert.equal(h.emotes.getParameters('wave').holdLastFrame, false);
    await h.emotes.play(entry.id); h.advance(1950);
    assert.equal(h.emotes.frame.weight, 1, 'no fade-out before reaching the final pose');
    assert.equal(h.emotes.status().holding, false);
    await new Promise(resolve => setImmediate(resolve));
    const before = notifications;
    h.advance(100);
    assert.equal(h.emotes.status().holding, true);
    assert.equal(notifications, before + 1, 'notify the UI when playback enters the held state');
    const held = structuredClone(h.emotes.frame);
    assert.equal(held.weight, 1);
    assert.ok(Math.abs(held.bones.find(([name]) => name === 'head')[1][0] - Math.SQRT1_2) < 1e-6);
    assert.ok(Math.abs(held.hips[1] + 0.8) < 1e-6);
    assert.ok(Math.abs(held.expressions[0][1] - 0.6) < 1e-6);
    await new Promise(resolve => setImmediate(resolve));
    const sends = h.sent.length;
    h.advance(5000); await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.emotes.frame, held, 'holding never wraps or samples beyond the clip');
    assert.equal(h.sent.length, sends + 1);
    assert.deepEqual(h.sent.at(-1)[2].frame, held, 'held poses refresh remote frame expiry');
    assert.equal(notifications, before + 1, 'holding does not flood UI notifications');
    h.emotes.setParameters(entry.id, { speed: 0.5 }); h.advance(0);
    assert.deepEqual(h.emotes.frame, held, 'editing speed keeps the final pose');
    h.emotes.destroy();
    const next = new AvatarEmotes(h.grid, null, h.now);
    assert.equal(next.getParameters(entry.id).holdLastFrame, true, 'the per-emote choice survives reload');
    next.resetParameters(entry.id); assert.equal(next.getParameters(entry.id).holdLastFrame, false);
    next.destroy();
});

test('loop takes precedence over holding and toggling hold off restores normal completion', async () => {
    const h = harness();
    await h.emotes.play('wave'); h.advance(3000);
    assert.equal(h.emotes.active, null, 'default one-shot playback still ends');
    await h.emotes.play('wave', { holdLastFrame: true, loop: true, preview: true }); h.advance(3500);
    assert.equal(h.emotes.status().holding, false);
    assert.equal(h.emotes.frame.emote.time, 0.5);
    h.emotes.setParameters('wave', { loop: false }); h.advance(3000);
    assert.equal(h.emotes.status().holding, true);
    assert.equal(h.emotes.frame.emote.time, 3);
    assert.ok(normalizeEmoteFrame(h.emotes.frame), 'builtin final time is valid on the wire');
    h.emotes.setParameters('wave', { holdLastFrame: false }); h.advance(0);
    assert.equal(h.emotes.active, null);
    h.emotes.destroy();
});

test('held emotes still stop on explicit stop, replacement, movement, policy and space changes', async () => {
    const h = harness(), policy = spaceEmotePolicy(h);
    const hold = async () => { await h.emotes.play('wave', { body: 'full', holdLastFrame: true, preview: true }); h.advance(4000); assert.equal(h.emotes.status().holding, true); };
    await hold(); h.emotes.stop(); assert.equal(h.emotes.getFrame(), null);
    await hold(); await h.emotes.play('nod'); assert.equal(h.emotes.active.id, 'nod');
    await hold(); h.modules.get('core.scene').velocity.x = 6; h.advance(); assert.equal(h.emotes.getFrame(), null);
    h.modules.get('core.scene').velocity.x = 0;
    await hold(); policy.properties.blockBuiltinEmotes = true; policy.refresh(); assert.equal(h.emotes.getFrame(), null);
    policy.properties.blockBuiltinEmotes = false;
    await hold(); for (const cb of h.events.get('context:changed')) cb(); assert.equal(h.emotes.getFrame(), null);
    h.emotes.destroy();
});

test('per-emote parameters migrate existing choices, persist independently and update only the edited gesture', async () => {
    const h = harness({ emoteOptions: { body: 'upper', speed: 1.25, bowDepth: 40, loop: false, preview: true } });
    assert.equal(h.emotes.getParameters('bow').bowDepth, 40);
    assert.equal(h.emotes.getParameters('wave').speed, 1.25);
    h.emotes.setOptions({ faceBlend: 0.35 });
    h.emotes.destroy();
    const next = new AvatarEmotes(h.grid, null, h.now);
    assert.equal(next.getParameters('bow').bowDepth, 40, 'saving only a global preserves migrated Bow settings');
    assert.equal(next.options.faceBlend, 0.35);
    next.setParameters('wave', { speed: 2, loop: true, body: 'full' });
    assert.equal(next.getParameters('bow').speed, 1.25);
    await next.play('wave', { preview: true });
    next.setParameters('bow', { speed: 0.5, bowDepth: 80 });
    assert.equal(next.active.options.speed, 2, 'editing Bow does not change an active Wave');
    next.setOptions({ faceBlend: 0 }); next.update();
    assert.equal(next.active.options.preview, true, 'global face edits keep an editor preview private');
    assert.equal(next.frame.faceWeight, 0);
    next.resetParameters('wave');
    assert.equal(next.active.options.speed, 1); assert.equal(next.options.faceBlend, 0);
    assert.equal(next.getParameters('bow').bowDepth, 80);
    assert.throws(() => next.rename('wave', 'Custom wave'), /imported/);
    assert.throws(() => next.setParameters('__proto__', { speed: 2 }), /Unknown/);
    h.grid.storage.set = () => false;
    assert.throws(() => next.setParameters('bow', { bowDepth: 1 }), /save/);
    assert.equal(next.getParameters('bow').bowDepth, 80, 'failed saves leave the current settings intact');
    next.destroy();
});

test('locomotion override keeps imported full-body gestures active through every movement mode', async () => {
    const h = harness(); importStore(h);
    const entry = await h.emotes.importFile(new File([makeVRMABlob()], 'Roll.vrma'));
    const scene = h.modules.get('core.scene');
    h.emotes.setParameters(entry.id, { body: 'full' });
    assert.equal(h.emotes.getParameters(entry.id).overrideLocomotion, false);
    for (const movement of [
        { velocity: { x: 1, z: 0 }, walkGrounded: true, crouching: false },
        { velocity: { x: 6, z: 0 }, walkGrounded: true, crouching: false },
        { velocity: { x: 1, z: 0 }, walkGrounded: false, crouching: false },
        { velocity: { x: 0, z: 0 }, walkGrounded: true, crouching: true },
        { velocity: { x: 1, z: 0 }, walkGrounded: true, crouching: true }
    ]) {
        Object.assign(scene, movement);
        await h.emotes.play(entry.id); h.advance(); assert.equal(h.emotes.active, null, 'default behavior cancels on movement');
        await new Promise(resolve => setImmediate(resolve));
        await h.emotes.play(entry.id, { overrideLocomotion: true }); h.advance(400);
        assert.equal(h.emotes.active.id, entry.id);
        assert.equal(h.emotes.frame.body, 'full'); assert.equal(h.emotes.frame.weight, 1);
        assert.ok(h.emotes.frame.hips, 'the moving emote retains ownership of its pelvis');
        assert.deepEqual(scene.velocity, movement.velocity, 'playback never changes player movement');
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(h.sent.at(-1)[2].frame, h.emotes.frame, 'peers receive the same full-body pose');
        h.emotes.setParameters(entry.id, { overrideLocomotion: false }); h.advance();
        assert.equal(h.emotes.active, null, 'turning override off restores cancellation immediately');
    }
    Object.assign(scene, { velocity: { x: 1, z: 0 }, walkGrounded: true, crouching: false });
    h.emotes.setParameters(entry.id, { overrideLocomotion: true }); h.emotes.setCommand(entry.id, 'roll');
    await h.emotes.play(h.emotes.resolveCommand('/roll').id); h.advance(2100);
    assert.equal(h.emotes.active, null, 'override does not change one-shot completion');
    await h.emotes.play(entry.id, { holdLastFrame: true, preview: true }); h.advance(3000);
    assert.equal(h.emotes.status().holding, true, 'held poses can also override movement');
    h.emotes.stop(); assert.equal(h.emotes.getFrame(), null);
    await h.emotes.play(entry.id, { loop: true, preview: true }); h.advance(7000);
    assert.ok(h.emotes.getFrame(), 'looping gestures keep playing during movement');
    for (const cb of h.events.get('layer:changed')) cb(); assert.equal(h.emotes.getFrame(), null);
    const policy = spaceEmotePolicy(h);
    await h.emotes.play(entry.id); h.advance(); policy.properties.blockCustomAnimations = true; policy.refresh();
    assert.equal(h.emotes.getFrame(), null, 'override cannot bypass space animation policy');
    h.emotes.destroy();
    const next = new AvatarEmotes(h.grid, null, h.now);
    assert.equal(next.getParameters(entry.id).overrideLocomotion, true);
    assert.equal(next.getParameters('wave').overrideLocomotion, false, 'choices remain per emote');
    next.resetParameters(entry.id); assert.equal(next.getParameters(entry.id).overrideLocomotion, false);
    next.destroy();
});

test('per-emote part toggles filter actual imported motion locally and on the wire, and survive reload', async () => {
    const h = harness(); importStore(h);
    const file = new File([makeVRMABlob(doc => {
        for (const name of ['leftUpperLeg', 'leftUpperArm', 'leftHand', 'leftIndexProximal', 'jaw']) {
            const node = doc.nodes.length; doc.nodes.push({ name }); doc.nodes[0].children.push(node);
            doc.extensions.VRMC_vrm_animation.humanoid.humanBones[name] = { node };
            doc.animations[0].channels.push({ sampler: 0, target: { node, path: 'rotation' } });
        }
        for (const node of [0, 1]) doc.animations[0].channels.push({ sampler: 0, target: { node, path: 'rotation' } });
    })], 'All parts.vrma');
    const entry = await h.emotes.importFile(file);
    h.emotes.setOptions({ faceBlend: 0.4 });
    await h.emotes.play(entry.id, { body: 'full', loop: true }); h.advance(500); await new Promise(resolve => setImmediate(resolve));
    for (const [part] of AVATAR_TRACKING_GROUPS) {
        h.emotes.setParameters(entry.id, { parts: { [part]: false } });
        h.advance(); await new Promise(resolve => setImmediate(resolve));
        assert.ok(h.emotes.frame.bones.every(([name]) => avatarTrackingBoneGroup(name) !== part), part);
        assert.deepEqual(h.sent.at(-1)[2].frame, h.emotes.frame, 'peers receive the same masked pose');
    }
    assert.deepEqual(h.emotes.frame.bones, []); assert.deepEqual(h.emotes.frame.expressions, []); assert.equal(h.emotes.frame.hips, null);
    assert.equal(h.emotes.frame.body, 'upper'); assert.equal(h.emotes.options.faceBlend, 0.4);
    h.modules.get('core.scene').velocity.x = 6; h.advance(); assert.ok(h.emotes.active, 'disabling hips and legs releases locomotion');
    h.emotes.setParameters(entry.id, { parts: { legs: true } }); h.advance(); assert.equal(h.emotes.active, null, 'leg emotes stop on movement');
    h.emotes.setParameters(entry.id, { parts: { legs: false, arms: true } });
    const saved = h.emotes.getParameters(entry.id); h.emotes.destroy();
    const next = new AvatarEmotes(h.grid, null, h.now);
    assert.deepEqual(next.getParameters(entry.id), saved); assert.equal(next.getParameters('wave').parts.head, true);
    next.setParameters(entry.id, { body: 'full' });
    assert.equal(next.getParameters(entry.id).parts.legs, true); assert.equal(next.getParameters(entry.id).parts.head, false, 'body range preserves individual upper-body choices');
    next.resetParameters(entry.id); assert.equal(next.getParameters(entry.id).parts.head, true); assert.equal(next.getParameters(entry.id).parts.legs, false);
    next.destroy();
});

for (const legacy of [false, true]) test(`VRM ${legacy ? 0 : 1} global facial influence blends against the tracked base without weakening body gestures`, async () => {
    const model = await parseModelAsset(makeMinimalVRMBlob({ hierarchy: true, legacy, customExpressions: true }), { name: 'test.vrm' });
    const layer = createModelAssetEmoteLayer(model), expressions = getModelAssetExpressionManager(model);
    const arm = getModelAssetHumanoidBones(model).find(b => b.name === 'rightUpperArm').node;
    const frame = { ...builtinEmoteClip('wave').sample(1), id: 'wave', label: 'Wave', weight: 1,
        expressions: [['JawOpen', 0.2]], faceWeight: 0 };
    try {
        const settle = weight => {
            for (let i = 0; i < 90; i++) {
                layer.restore(); expressions.setValue('JawOpen', 0.8);
                layer.apply({ ...frame, faceWeight: weight }, 1 / 60);
            }
            return expressions.getValue('JawOpen');
        };
        assert.ok(Math.abs(settle(0) - 0.8) < 0.001, '0% leaves tracking intact');
        const waved = arm.quaternion.clone();
        assert.ok(Math.abs(settle(0.5) - 0.5) < 0.001, '50% blends, rather than scaling expression values toward zero');
        assert.ok(Math.abs(settle(1) - 0.2) < 0.001);
        assert.ok(arm.quaternion.angleTo(waved) < 0.001, 'body influence stays full');
        assert.ok(Math.abs(settle(0) - 0.8) < 0.001, 'turning face influence down releases current facial ownership');
    } finally { layer.restore(); disposeModelAsset(model); }
});

test('global facial influence is included in signed pose payloads and defaults safely for older frames', async () => {
    const h = harness(); h.emotes.setOptions({ faceBlend: 0.4 });
    await h.emotes.play('wave'); h.advance(); await Promise.resolve();
    assert.equal(h.sent[0][2].frame.faceWeight, 0.4);
    assert.equal(normalizeEmoteFrame(h.sent[0][2].frame).faceWeight, 0.4);
    const { faceWeight, ...old } = h.sent[0][2].frame;
    assert.equal(normalizeEmoteFrame(old).faceWeight, 1);
    for (const value of [null, NaN, Infinity, -1, 2, '0.5']) assert.equal(normalizeEmoteFrame({ ...old, faceWeight: value }), null);
    h.emotes.destroy();
});

test('receiver checks signer, colocation, room, freshness, ordering and frame bounds; lost peers fade out', () => {
    const h = harness();
    const event = { verified: true, signature: 'test', fromPeerId: 'peer', signer: 'peer-key', timestamp: 1000,
        clockId: 'clock', receiverClockId: 'clock', receivedNetworkAt: 1000,
        payload: { roomId: 'layer--1', frame: { ...builtinEmoteClip('wave').sample(1), id: 'wave', label: 'Wave', weight: 1 } } };
    for (const bad of [{ verified: false }, { signer: 'other-key' }, { fromPeerId: 'other' }, { timestamp: -4000 },
        { payload: { ...event.payload, roomId: 'other-room' } }, { payload: { ...event.payload, frame: { ...event.payload.frame, hips: [Infinity, 0, 0] } } }]) assert.equal(h.emotes.receive({ ...event, ...bad }), false);
    assert.equal(h.emotes.receive(event), true); assert.ok(h.emotes.getFrame('peer-key'));
    assert.equal(h.emotes.receive(event), false, 'replay refused');
    h.advance(800); assert.equal(h.emotes.getFrame('peer-key'), null, 'stalled sender expires');
    h.modules.get('core.presence').api.isColocated = () => false;
    assert.equal(h.emotes.receive({ ...event, timestamp: 2000, receivedNetworkAt: 2000 }), false);
});

test('blocked custom motion reconstructs scene ragdolls from bounded startup state instead of supplied poses', () => {
    const h = harness(), { properties, refresh } = spaceEmotePolicy(h);
    const ragdoll = { origin: [3, 1, -2], yaw: 0.3, velocity: [6, -1, 0], angularVelocity: [0, 2, 0] };
    let sampled;
    const canonical = { bones: [['hips', [0, 0, 0, 1]]], expressions: [], hips: [0, -0.7, 0] };
    h.modules.get('core.presence').manager.avatarEntities = new Map([['peer-key', { _avatarLease: {
        getBuiltinEmoteClip: id => id === 'ragdoll' ? { sample(time, body, options) { sampled = { time, body, options }; return canonical; } } : null
    } }]]);
    properties.blockCustomAnimations = true; refresh();
    const frame = { id: 'fall', label: 'Ragdoll', weight: 1, bones: [['head', [1, 0, 0, 0]]], expressions: [['angry', 1]], hips: [400, 400, 400],
        emote: { type: 'builtin', id: 'ragdoll', time: 2, ragdoll, parameters: {} } };
    const receive = frame => h.emotes.receive({ verified: true, signature: 'test', fromPeerId: 'peer', signer: 'peer-key',
        clockId: 'clock', receiverClockId: 'clock', timestamp: h.now(), receivedNetworkAt: h.now(), payload: { roomId: 'layer--1', frame } });
    assert.equal(receive({ ...frame, hips: [4096, 4096, 4096] }), false, 'a verified signature cannot bypass the tighter offset budget');
    assert.equal(h.emotes.getFrame('peer-key'), null, 'the oversized signed pose is never retained');
    assert.equal(receive(frame), true);
    const actual = h.emotes.getFrame('peer-key');
    assert.deepEqual(actual.hips, canonical.hips); assert.deepEqual(actual.bones, canonical.bones); assert.deepEqual(actual.expressions, []);
    assert.deepEqual(sampled.options.ragdoll, ragdoll); assert.equal(sampled.time, 2); assert.equal(sampled.body, 'full');
    h.emotes.destroy();
});

test('viewers enforce both emote rules and rebuild permitted built-ins instead of trusting supplied joint poses', () => {
    const h = harness(), { properties, refresh } = spaceEmotePolicy(h);
    const raw = { id: 'session', label: 'Wave', weight: 1, bones: [['head', [1, 0, 0, 0]]], expressions: [['angry', 1]], hips: [1, 1, 1] };
    const receive = frame => h.emotes.receive({ verified: true, signature: 'test', fromPeerId: 'peer', signer: 'peer-key',
        clockId: 'clock', receiverClockId: 'clock', timestamp: h.now(), receivedNetworkAt: h.now(), payload: { roomId: 'layer--1', frame } });
    const custom = { ...raw, emote: { type: 'custom' } };
    assert.equal(receive(custom), true); assert.ok(h.emotes.getFrame('peer-key'));
    properties.blockCustomAnimations = true;
    assert.equal(h.emotes.getFrame('peer-key'), null); refresh();
    properties.blockCustomAnimations = false; refresh();
    assert.equal(h.emotes.getFrame('peer-key'), null, 'lifting the rule does not resurrect discarded motion');
    properties.blockCustomAnimations = true; h.advance();
    assert.equal(receive(custom), false);
    assert.equal(receive(raw), false, 'legacy poses without a category cannot evade an active rule');
    const builtin = { ...raw, emote: { type: 'builtin', id: 'wave', time: 1, parameters: {} } };
    assert.equal(receive(builtin), true);
    const frame = h.emotes.getFrame('peer-key'), canonical = builtinEmoteClip('wave').sample(1, 'upper');
    assert.deepEqual(frame.bones, canonical.bones);
    assert.deepEqual(frame.expressions, canonical.expressions);
    assert.equal(frame.hips, null, 'arbitrary hip offsets cannot hide behind a built-in label');
    properties.blockBuiltinEmotes = true; refresh(); h.advance();
    assert.equal(h.emotes.getFrame('peer-key'), null); assert.equal(receive(builtin), false);
    properties.blockCustomAnimations = false; refresh();
    assert.equal(receive(custom), true); assert.deepEqual(h.emotes.getFrame('peer-key').bones, raw.bones);
    h.advance(); assert.equal(receive(raw), false);
    properties.blockBuiltinEmotes = false; refresh();
    assert.equal(receive(raw), true, 'unrestricted spaces retain compatibility with older senders');
    for (const emote of [null, { type: 'admin' }, { type: 'builtin', id: 'custom-id', time: 1 },
        { type: 'builtin', id: 'wave', time: -1 }, { type: 'builtin', id: 'wave', time: 4 },
        { type: 'builtin', id: 'wave', time: NaN }]) assert.equal(normalizeEmoteFrame({ ...raw, emote }), null);
    h.emotes.destroy();
});

test('stop/replacement wins an asynchronous import load and persisted library survives a new service', async () => {
    const h = harness(), blob = makeVRMABlob(), file = new File([blob], 'My nod.vrma');
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))].map(n => n.toString(16).padStart(2, '0')).join('');
    h.modules.set('core.inventory', { api: { addFile: async () => ({ hash }) } });
    const entry = await h.emotes.importFile(file); assert.equal(entry.label, 'My nod');
    h.emotes.destroy();
    const next = new AvatarEmotes(h.grid, null, h.now); assert.equal(next.list().at(-1).hash, hash);
    let release; h.modules.set('core.storage', { api: { loadBlob: () => new Promise(resolve => { release = resolve; }) } });
    const pending = next.play(entry.id); next.stop(); release(blob); assert.equal(await pending, null); assert.equal(next.active, null);
    next.rename(entry.id, 'Greeting'); assert.equal(next.list().at(-1).label, 'Greeting');
    next.remove(entry.id); assert.equal(next.list().length, BUILTIN_EMOTES.length); next.destroy();
});

for (const file of [makeFBXFile({ binary: true }), makeBVHFile()]) test(`${file.name} survives library reload with a nameless stored blob`, async () => {
    const h = harness(), { files } = importStore(h);
    const entry = await h.emotes.importFile(file), hash = entry.hash, blob = files.get(hash);
    assert.equal(entry.format, file.name.endsWith('.fbx') ? 'vrma' : 'bvh');
    assert.equal((await h.emotes.importFile(file)).id, entry.id);
    h.emotes.setParameters(entry.id, { body: 'full', speed: 1.5, loop: true });
    h.emotes.rename(entry.id, 'My motion'); h.emotes.destroy();
    const next = new AvatarEmotes(h.grid, null, h.now);
    try {
        assert.equal(next.list().at(-1).label, 'My motion');
        assert.deepEqual(await next.getAsset(entry.id), { hash, name: `My motion.${entry.format}`, size: blob.size, mimeType: 'application/octet-stream' });
        await assert.rejects(next.getAsset('wave'), /imported animation/);
        await next.play(entry.id, { preview: true });
        assert.ok(next.active.clip.sample(1, 'full').bones.length);
        assert.equal(next.active.options.speed, 1.5);
        assert.equal(next.active.options.body, 'full');
        assert.equal(next.active.options.loop, true);
    } finally { next.destroy(); }
});

test('GLB selection saves source and portable clips for player and AI avatars across reloads', async () => {
    const h = harness(), source = makeGLBAnimationFile(), files = new Map(), names = new Map();
    h.modules.set('core.inventory', { api: { addFile: async file => {
        const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))].map(n => n.toString(16).padStart(2, '0')).join('');
        files.set(hash, new Blob([file])); names.set(hash, file.name); return { hash };
    } } });
    h.modules.set('core.storage', { api: { loadBlob: async hash => files.get(hash) } });
    assert.equal((await h.emotes.inspectImport(source)).length, 2); assert.equal(files.size, 0);
    await assert.rejects(h.emotes.importFile(source), /Choose an animation/); assert.equal(files.size, 0);
    const nod = await h.emotes.importFile(source, { clipIndex: 0 });
    const crouch = await h.emotes.importFile(source, { clipIndex: 1 });
    assert.equal(nod.format, 'vrma'); assert.equal(nod.label, 'Nod'); assert.notEqual(nod.hash, crouch.hash);
    assert.equal((await h.emotes.importFile(source, { clipIndex: 0 })).id, nod.id);
    assert.equal(files.size, 3); assert.ok([...names.values()].includes(source.name));
    h.emotes.destroy(); const next = new AvatarEmotes(h.grid, null, h.now);
    try {
        const asset = await next.getAsset(crouch.id);
        assert.equal(asset.name, 'Crouch.vrma'); assert.equal(asset.hash, crouch.hash);
        await next.play(crouch.id, { preview: true, body: 'full' });
        assert.ok(Math.abs(next.active.clip.sample(1, 'full').hips[1] + 0.3) < 1e-6);
        next.remove(nod.id); next.remove(crouch.id); assert.equal(files.size, 3, 'removal leaves Inventory intact');
    } finally { next.destroy(); }
});

test('bulk GLB import skips existing clips without replacing edits, stores the source once, and can be repeated', async () => {
    const h = harness(), { files, writes } = importStore(h), source = makeGLBAnimationFile(), progress = [];
    const existing = await h.emotes.importFile(source, { clipIndex: 0 });
    h.emotes.rename(existing.id, 'My nod'); h.emotes.setParameters(existing.id, { speed: 1.5, parts: { face: false } });
    writes.length = 0;
    const result = await h.emotes.importLibrary(source, { onProgress: item => progress.push(item) });
    assert.deepEqual(result.imported.map(e => e.label), ['Crouch']); assert.deepEqual(result.skipped.map(e => e.label), ['My nod']);
    assert.deepEqual(result.errors, []); assert.equal(result.cancelled, false);
    assert.deepEqual(progress.filter(p => p.stage === 'importing').map(p => [p.completed, p.total]), [[0, 2], [1, 2]]);
    assert.deepEqual(writes, [source.name, 'Crouch.vrma']); assert.equal(files.size, 3);
    assert.equal(h.emotes.getParameters(existing.id).speed, 1.5); assert.equal(h.emotes.getParameters(existing.id).parts.face, false);
    writes.length = 0;
    const repeated = await h.emotes.importLibrary(source);
    assert.equal(repeated.imported.length, 0); assert.equal(repeated.skipped.length, 2); assert.equal(writes.length, 0);
    h.emotes.destroy(); const next = new AvatarEmotes(h.grid, null, h.now);
    assert.equal(next.library.length, 2); assert.ok((await next.getAsset(result.imported[0].id)).name.endsWith('.vrma')); next.destroy();
});

test('a large saved library survives reload and loads only the selected animation', async () => {
    const entries = Array.from({ length: EMOTE_LIBRARY_LIMIT - 1 }, (_, i) => {
        const hash = (i + 1).toString(16).padStart(16, '0') + 'a'.repeat(48);
        return { id: 'custom-' + hash.slice(0, 16), hash, label: `Existing ${i}`, duration: 1, format: 'vrma' };
    });
    const h = harness({ emoteLibrary: entries }), { files, writes } = importStore(h);
    assert.equal(h.emotes.library.length, EMOTE_LIBRARY_LIMIT - 1);
    assert.equal(h.emotes.clipCache.size, 0);
    const imported = await h.emotes.importFile(new File([makeVRMABlob()], 'Last animation.vrma'));
    h.emotes.rename(imported.id, 'Saved at the end');
    h.emotes.setParameters(imported.id, { speed: 1.5, parts: { face: false } });
    assert.equal(writes.length, 1);
    h.emotes.destroy();
    let loads = 0;
    h.modules.get('core.storage').api.loadBlob = async hash => { loads++; return files.get(hash); };
    const next = new AvatarEmotes(h.grid, null, h.now);
    try {
        assert.equal(next.list().length, EMOTE_LIBRARY_LIMIT + BUILTIN_EMOTES.length);
        assert.equal(next.list().at(-1).label, 'Saved at the end');
        assert.equal(next.getParameters(imported.id).speed, 1.5);
        assert.equal(next.getParameters(imported.id).parts.face, false);
        assert.equal(loads, 0, 'restoring metadata never reads animation bytes');
        await next.play(imported.id, { preview: true });
        assert.equal(next.status().playing, 'Saved at the end');
        assert.equal(loads, 1); assert.equal(next.clipCache.size, 1);
    } finally { next.destroy(); }
});

test('bulk import reports a bad clip, keeps valid clips, and respects capacity without rejecting duplicates', async () => {
    const h = harness(), { writes } = importStore(h);
    const bad = makeGLBAnimationFile(doc => { doc.animations[1].samplers[0].interpolation = 'CUBICSPLINE'; });
    const partial = await h.emotes.importLibrary(bad);
    assert.equal(partial.imported.length, 1); assert.equal(partial.errors[0].label, 'Crouch'); assert.match(partial.errors[0].message, /linear or step/);
    assert.equal(writes.filter(n => n === bad.name).length, 1);
    h.emotes.saveLibrary([...h.emotes.library, ...Array.from({ length: EMOTE_LIBRARY_LIMIT - 1 }, (_, i) => {
        const hash = (i + 1).toString(16).padStart(16, '0') + 'a'.repeat(48);
        return { id: 'custom-' + hash.slice(0, 16), hash, label: `Existing ${i}`, duration: 1, format: 'vrma' };
    })]);
    writes.length = 0;
    const full = await h.emotes.importLibrary(makeGLBAnimationFile());
    assert.equal(full.skipped.length, 1); assert.equal(full.imported.length, 0); assert.match(full.errors[0].message, /full/);
    assert.ok(full.errors[0].message.includes(EMOTE_LIBRARY_LIMIT.toLocaleString()));
    assert.equal(writes.length, 0); assert.equal(h.emotes.library.length, EMOTE_LIBRARY_LIMIT); h.emotes.destroy();
});

test('bulk import cancellation preserves completed clips and unload prevents late library writes', async () => {
    const h = harness(); importStore(h);
    const abort = new AbortController();
    const result = await h.emotes.importLibrary(makeGLBAnimationFile(), { signal: abort.signal,
        onProgress: p => { if (p.completed === 1) abort.abort(); } });
    assert.equal(result.cancelled, true); assert.equal(result.imported.length, 1); assert.equal(h.emotes.library.length, 1); h.emotes.destroy();
    const pending = harness(); let started, finish, calls = 0;
    const saving = new Promise(resolve => { started = resolve; });
    pending.modules.set('core.inventory', { api: { addFile: () => { calls++; started(); return new Promise(resolve => { finish = resolve; }); } } });
    const operation = pending.emotes.importLibrary(makeGLBAnimationFile()); await saving;
    pending.emotes.destroy(); finish({ hash: 'a'.repeat(64) });
    assert.equal((await operation).cancelled, true); assert.equal(calls, 1); assert.equal(pending.emotes.library.length, 0);
    assert.equal(pending.records.has('emoteLibrary'), false);
});

test('chat commands perform only on submission, preserve failed drafts, and send plain action text', async () => {
    const played = [], sent = [], errors = [];
    const modules = new Map([
        ['core.presence', { api: { playEmote: async id => { played.push(id); if (id === 'bad') throw new Error('Unknown emote'); return { action: 'waves' }; } } }],
        ['core.network', { api: { chat: { getActiveRoomId: () => 'here', sendMessage: text => { sent.push(text); return {}; } } } }],
        ['core.ui', { api: { showNotification: message => errors.push(message) } }]
    ]);
    const panel = new ChatPanel({ modules: { get: id => modules.get(id) } });
    const tab = { id: 'layer:here', type: 'layer', roomId: 'here', draft: '/wave' }; panel.tabs = [tab]; panel.activeTabId = tab.id;
    panel._retainTab = () => {}; panel._persistState = () => {}; panel._renderAll = () => {};
    await panel._sendActive(); assert.deepEqual(played, ['wave']); assert.deepEqual(sent, ['/me waves']); assert.equal(tab.draft, '');
    tab.draft = '/emote bad'; await panel._sendActive(); assert.equal(tab.draft, '/emote bad'); assert.equal(errors.length, 1);
    tab.draft = '/wave'; tab.roomId = 'old-room'; await panel._sendActive(); assert.equal(sent.length, 1);
    tab.roomId = 'here'; tab.draft = '/me smiles'; await panel._sendActive(); assert.equal(sent.at(-1), '/me smiles');
    assert.deepEqual(parseEmoteCommand('/EmOtE My nod'), { type: 'play', id: 'My nod' });
    assert.equal(parseEmoteCommand('hello /wave'), null);
    assert.deepEqual(parseEmoteCommand('/think'), { type: 'play', id: 'think' });
    assert.deepEqual(parseEmoteCommand('/thinking'), { type: 'play', id: 'think' });
    let finish;
    modules.get('core.presence').api.playEmote = () => new Promise(resolve => { finish = resolve; });
    tab.draft = '/wave'; const pending = panel._sendActive(); tab.draft = 'Next message';
    finish({ action: 'waves' }); await pending; assert.equal(tab.draft, 'Next message', 'loading an animation does not erase newer typing');
});

test('chat resolves customized commands through the current Presence instance and keeps conversation restrictions', async () => {
    const h = harness(), sent = [], played = [], errors = [];
    h.emotes.setCommand('wave', 'hello');
    const presence = h.modules.get('core.presence');
    presence.api.resolveEmoteCommand = text => h.emotes.resolveCommand(text);
    presence.api.playEmote = async id => { played.push(id); return { action: id === 'wave' ? 'waves' : 'nods' }; };
    h.modules.get('core.network').api.chat.sendMessage = text => { sent.push(text); return {}; };
    h.modules.set('core.ui', { api: { showNotification: message => errors.push(message) } });
    const panel = new ChatPanel(h.grid), tab = { id: 'layer:here', type: 'layer', roomId: 'layer--1', draft: '/HELLO' };
    panel.tabs = [tab]; panel.activeTabId = tab.id;
    panel._retainTab = () => {}; panel._persistState = () => {}; panel._renderAll = () => {};
    await panel._sendActive(); assert.deepEqual(played, ['wave']); assert.deepEqual(sent, ['/me waves']);
    tab.type = 'dm'; tab.draft = '/hello'; await panel._sendActive();
    assert.equal(played.length, 1); assert.equal(sent.length, 1); assert.equal(tab.draft, '/hello'); assert.equal(errors.length, 1);
    tab.type = 'layer';
    h.modules.set('core.presence', { api: { ...presence.api, resolveEmoteCommand: text => parseEmoteCommand(text, new Map([['hello', 'nod']])) } });
    await panel._sendActive(); assert.equal(played.at(-1), 'nod'); assert.equal(sent.at(-1), '/me nods');
    h.emotes.destroy();
});


test('mixed-file bulk import expands FBX takes, continues after bad files, and preserves duplicates and settings', async () => {
    const h = harness(), { writes, files } = importStore(h);
    const fbx = makeFBXLibraryFile(), glb = makeGLBAnimationFile(), bvh = makeBVHFile();
    const vrma = new File([makeVRMABlob()], 'Face.vrma');
    const corrupt = new File(['broken FBX'], 'Broken.fbx'), unsupported = new File(['other'], 'Other.txt');
    const selected = [fbx, corrupt, glb, bvh, unsupported, vrma], progress = [];
    const result = await h.emotes.importFiles(selected, { onProgress: p => progress.push(p) });
    assert.deepEqual(result.imported.map(e => e.label), ['Test Nod', 'Second nod', 'Nod', 'Crouch', 'Motion nod', 'Face']);
    assert.equal(result.errors.length, 2); assert.equal(result.cancelled, false);
    assert.deepEqual(result.errors.map(e => e.file), ['Broken.fbx', 'Other.txt']);
    assert.equal(writes.filter(n => n === fbx.name).length, 1); assert.equal(writes.filter(n => n === glb.name).length, 1);
    assert.deepEqual([...new Set(progress.map(p => p.fileIndex))], [0, 1, 2, 3, 4, 5]);
    const id = result.imported[1].id;
    h.emotes.rename(id, 'My second nod'); h.emotes.setParameters(id, { parts: { head: false } }); writes.length = 0;
    const retry = await h.emotes.importFiles(selected);
    assert.equal(retry.imported.length, 0); assert.equal(retry.skipped.length, 6); assert.equal(writes.length, 0);
    assert.equal(h.emotes.getParameters(id).parts.head, false);
    h.emotes.destroy(); const next = new AvatarEmotes(h.grid, null, h.now);
    assert.equal(next.library.length, 6);
    const asset = await next.getAsset(id); assert.equal(asset.name, 'My second nod.vrma');
    assert.ok((await loadEmoteClip(files.get(asset.hash))).sample(1).bones[0][1][0] < 0);
    next.destroy();
});

test('bulk FBX failures are isolated to one take, and cancellation between files stops the queue', async () => {
    const h = harness(); importStore(h);
    const bad = makeFBXLibraryFile({ mutate(nodes) {
        nodes.find(n => n.name === 'Objects').children.find(n => n.props[0] === 114).children[1].props[0].values[1] = NaN;
    } });
    const partial = await h.emotes.importLibrary(bad);
    assert.equal(partial.imported.length, 1); assert.equal(partial.errors.length, 1);
    assert.equal(partial.errors[0].label, 'Second nod'); assert.match(partial.errors[0].message, /invalid animation keys/);
    const abort = new AbortController();
    const result = await h.emotes.importFiles([makeBVHFile(), makeGLBAnimationFile()], { signal: abort.signal,
        onProgress: p => { if (p.fileIndex === 1) abort.abort(); } });
    assert.equal(result.cancelled, true); assert.equal(result.imported.length, 1); assert.equal(h.emotes.library.length, 2);
    await assert.rejects(h.emotes.importFiles(Array(65).fill(makeBVHFile())), /64/);
    h.emotes.destroy();
});
