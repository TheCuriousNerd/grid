// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { XRAvatarTracking } from '../src/modules/core/webxr/XRAvatarTracking.js';
import { AvatarXRTracking, normalizeXRAvatarTargets } from '../src/modules/core/presence/AvatarXRTracking.js';
import { normalizeAvatarTracking } from '../shared/avatar-tracking.js';
import { acquireAvatarModel } from '../src/modules/core/presence/AvatarModel.js';
import { AssetManager } from '../src/modules/core/assets/AssetManager.js';
import { getModelAssetHumanoidBones } from '../src/modules/core/assets/ModelAssetLoader.js';
import { makeMinimalVRMBlob } from './helpers/vrm-fixture.mjs';

const target = (position = [0, 1.6, 0], orientation = [0, 0, 0, 1]) => ({ position, orientation });
const pose = value => ({ transform: { position: Object.fromEntries(['x', 'y', 'z'].map((key, i) => [key, value.position[i]])),
    orientation: Object.fromEntries(['x', 'y', 'z', 'w'].map((key, i) => [key, value.orientation[i]])) } });

test('head, controllers and wrist joints use the same reference space; transient gaze pointers never become hands', () => {
    const received = [], cleared = [], reference = {};
    const lease = { setXRTrackingTargets: value => cleared.push(value) };
    const presence = { manager: { selfAvatar: { _avatarLease: lease } }, api: { setXRTrackingTargets: value => { received.push(value); return true; } } };
    const tracking = new XRAvatarTracking({ modules: { get: () => presence } });
    const controller = {}, wrist = {}, pinch = {};
    const session = { visibilityState: 'visible', inputSources: [
        { handedness: 'left', hand: new Map([['wrist', wrist]]) },
        { handedness: 'left', targetRayMode: 'tracked-pointer', gripSpace: controller },
        { handedness: 'right', targetRayMode: 'transient-pointer', gripSpace: pinch },
        { handedness: 'right', hand: new Map([['wrist', wrist]]) }
    ] };
    const frame = {
        getViewerPose(space) { assert.equal(space, reference); return pose(target()); },
        getPose(space, ref) { assert.equal(ref, reference); assert.equal(space, controller); return pose(target([-0.3, 1.3, -0.4])); },
        getJointPose(space, ref) { assert.equal(ref, reference); assert.equal(space, wrist); return pose(target([0.3, 1.3, -0.4])); }
    };
    assert.equal(tracking.update(frame, reference, session), true);
    assert.deepEqual(received[0].left.position, [-0.3, 1.3, -0.4]);
    assert.deepEqual(received[0].right.position, [0.3, 1.3, -0.4]);
    session.inputSources = [];
    tracking.update(frame, reference, session);
    assert.equal(received.at(-1).left, null); assert.equal(received.at(-1).right, null);
    session.visibilityState = 'visible-blurred';
    assert.equal(tracking.update(frame, reference, session), false); assert.deepEqual(cleared, [null]);
    session.visibilityState = 'visible'; tracking.update(frame, reference, session);
    frame.getViewerPose = () => null;
    assert.equal(tracking.update(frame, reference, session), false); assert.equal(cleared.length, 2);
    tracking.destroy(); tracking.destroy();
});

test('XR target normalization bounds values and clones snapshots', () => {
    for (const head of [null, target([NaN, 1, 0]), target([0, 1, 0], [0, 0, 0, 0]), target([0, Infinity, 0])]) {
        assert.equal(normalizeXRAvatarTargets({ head }), null);
    }
    const value = { head: target(undefined, [0, 0, 0, 2]), left: target([1, 2, 3]) };
    const result = normalizeXRAvatarTargets(value);
    value.left.position[0] = 9;
    assert.deepEqual(result.head.orientation, [0, 0, 0, 1]); assert.equal(result.left.position[0], 1);
});

test('local hand markers remain available without a VRM and dispose on session teardown', () => {
    const scene = new THREE.Scene(), tracking = new XRAvatarTracking({ modules: { get: id => id === 'core.scene' ? { scene } : null } });
    const frame = { getViewerPose: () => pose(target()), getPose: () => pose(target([-0.2, 1.3, -0.4])) };
    const session = { inputSources: [{ handedness: 'left', gripSpace: {} }] };
    tracking.update(frame, {}, session);
    const marker = scene.children[0];
    assert.equal(marker.name, 'xr-left-hand'); assert.equal(marker.visible, true);
    assert.deepEqual(marker.position.toArray(), [-0.2, 1.3, -0.4]);
    assert.equal(marker.userData.entityId, undefined);
    session.inputSources = []; tracking.update(frame, {}, session); assert.equal(marker.visible, false);
    let disposed = 0; for (const child of marker.children) child.geometry.addEventListener('dispose', () => disposed++);
    tracking.destroy(); tracking.destroy();
    assert.equal(scene.children.length, 0); assert.equal(disposed, 2);
});

test('XR body root uses actual avatar eye offset and follows room-scale crouch without saved camera settings', () => {
    const lease = { getXRRootOffset: () => [0, 1.6, 0.1], setXRTrackingTargets() {} };
    const presence = { manager: { selfAvatar: { _avatarLease: lease } }, api: { setXRTrackingTargets: () => true } };
    const tracking = new XRAvatarTracking({ modules: { get: id => id === 'core.presence' ? presence : null } });
    const rotation = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2).toArray();
    let head = target([4, 2, 7], rotation);
    const frame = { getViewerPose: () => pose(head) };
    tracking.update(frame, {}, { inputSources: [] });
    assert.ok(Math.abs(tracking.getPlayerPose().position.x - 3.9) < 1e-7);
    assert.ok(Math.abs(tracking.getPlayerPose().position.y - 0.4) < 1e-7);
    head = target([4, 1.6, 7], rotation);
    tracking.update(frame, {}, { inputSources: [] });
    assert.equal(tracking.getPlayerPose().position.y, 0);
    tracking.clear(); assert.equal(tracking.getPlayerPose(), null);
});

function rig() {
    const group = new THREE.Group(), root = new THREE.Group(), spine = new THREE.Object3D(), head = new THREE.Object3D();
    group.rotation.y = Math.PI; group.add(spine); spine.position.y = 1.2; spine.add(head); head.position.y = 0.4;
    const bones = new Map([['head', head]]);
    for (const [side, x] of [['left', 1], ['right', -1]]) {
        const upper = new THREE.Object3D(), lower = new THREE.Object3D(), hand = new THREE.Object3D();
        spine.add(upper); upper.position.set(x * 0.2, 0.2, 0); upper.add(lower); lower.position.x = x * 0.3;
        lower.add(hand); hand.position.x = x * 0.25;
        bones.set(`${side}UpperArm`, upper); bones.set(`${side}LowerArm`, lower); bones.set(`${side}Hand`, hand);
    }
    let now = 0;
    const tracking = new AvatarXRTracking(group, bones, () => now);
    root.add(group); root.position.set(7, 2, -4); root.rotation.y = 0.8; root.updateWorldMatrix(true, true);
    return { group, root, bones, tracking, tick: () => { now += 300; } };
}

test('world targets produce head rotation and reachable hand IK with translated/turned avatar; sampling restores the mixer', () => {
    const { group, root, bones, tracking } = rig(), options = normalizeAvatarTracking({ smoothing: 0 });
    const handPosition = root.localToWorld(new THREE.Vector3(-0.3, 1.25, -0.3));
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.2, 1.1, -0.15, 'YXZ'));
    tracking.receive({ head: target(undefined, q.toArray()), left: target(handPosition.toArray(), q.toArray()) });
    const original = new Map([...bones].map(([name, node]) => [name, node.quaternion.clone()]));
    const frame = tracking.sample(options);
    for (const [name, node] of bones) assert.ok(node.quaternion.angleTo(original.get(name)) < 1e-7, 'sample must restore every solved joint');
    for (const [name, rotation] of frame.bones) bones.get(name).quaternion.fromArray(rotation);
    group.updateWorldMatrix(true, true);
    assert.ok(bones.get('leftHand').getWorldPosition(new THREE.Vector3()).distanceTo(handPosition) < 1e-6);
    const desiredHead = q.clone().multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI));
    assert.ok(bones.get('head').getWorldQuaternion(new THREE.Quaternion()).angleTo(desiredHead) < 1e-6);
});

test('tracking loss and disabled body groups relinquish XR ownership without freezing stale bones', () => {
    const { tracking, tick } = rig();
    tracking.receive({ head: target(), left: target([-0.3, 1.2, -0.3]) });
    let frame = tracking.sample(normalizeAvatarTracking({ arms: false, hands: false }));
    assert.deepEqual(frame.bones.map(([name]) => name), ['head']);
    tick(); assert.equal(tracking.active, false);
    assert.deepEqual(tracking.sample(normalizeAvatarTracking()), { bones: [], expressions: [] });
    assert.equal(tracking.sample(normalizeAvatarTracking()), null);
    tracking.receive({ head: target() });
    assert.deepEqual(tracking.sample(normalizeAvatarTracking({ enabled: false })), null);
});

test('real VRM leases convert XR to canonical sharing, respect tracking preferences, and release source ownership', async () => {
    globalThis.ProgressEvent ||= class {};
    const assets = new AssetManager({ modules: { get: () => null } });
    const blob = makeMinimalVRMBlob({ hierarchy: true, fullBodyBounds: true });
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
    const selection = { kind: 'vrm', hash: [...digest].map(n => n.toString(16).padStart(2, '0')).join(''), size: blob.size, height: 1.7 };
    let settings = normalizeAvatarTracking({ smoothing: 0 });
    const grid = { modules: { get: id => id === 'core.assets' ? { api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } }
        : id === 'core.presence' ? { api: { getTrackingSettings: () => settings } } : null } };
    const lease = await acquireAvatarModel(grid, selection, blob, { own: true });
    const remote = await acquireAvatarModel(grid, selection, blob);
    try {
        assert.equal(remote.setXRTrackingTargets({ head: target() }), false);
        assert.ok(lease.getXRRootOffset()[1] > 1.4 && lease.getXRRootOffset()[1] < 1.8, 'actual avatar eye height replaces arbitrary desktop orbit origin');
        const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), 0.4).toArray();
        for (let i = 0; i < 30; i++) { lease.setXRTrackingTargets({ head: target(undefined, q), left: target([-0.3, 1.3, -0.2]) }); lease.update(1 / 60, 'idle'); }
        const frame = lease.getSharedTrackingFrame();
        assert.equal(frame.avatarHash, selection.hash);
        assert.ok(frame.bones.some(([name]) => name === 'head'));
        assert.ok(frame.bones.some(([name]) => name === 'leftUpperArm'));
        assert.ok(frame.bones.every(([, value]) => value.length === 4 && value.every(Number.isFinite)));
        assert.equal(Object.hasOwn(frame, 'position'), false);
        assert.equal(lease.setTrackingFrame({ bones: [], expressions: [] }), false, 'XR owns the local pose while active');
        settings = normalizeAvatarTracking({ enabled: false });
        lease.update(1 / 60, 'idle'); assert.equal(lease.getSharedTrackingFrame(), null);
        lease.setXRTrackingTargets(null);
        assert.equal(lease.setTrackingFrame({ bones: [], expressions: [] }), true);
        const bones = new Map(getModelAssetHumanoidBones(lease.model).map(({ name, node }) => [name, node]));
        assert.ok(bones.get('head'));
    } finally { lease.release(); remote.release(); assets.destroy(); }
    assert.equal(lease.setXRTrackingTargets({ head: target() }), false);
});

test('XR eye calibration follows scaled VRM0 and VRM1 rigs', async () => {
    globalThis.ProgressEvent ||= class {};
    const assets = new AssetManager({ modules: { get: () => null } });
    const grid = { modules: { get: id => id === 'core.assets' ? { api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } } : null } };
    try {
        for (const legacy of [false, true]) {
            const blob = makeMinimalVRMBlob({ hierarchy: true, fullBodyBounds: true, legacy });
            const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))].map(n => n.toString(16).padStart(2, '0')).join('');
            let base;
            for (const scale of [1, 0.5, 2]) {
                const lease = await acquireAvatarModel(grid, { kind: 'vrm', hash, size: blob.size, height: 1.7, scale }, blob, { own: true });
                try {
                    const offset = lease.getXRRootOffset();
                    if (scale === 1) base = offset;
                    assert.ok(new THREE.Vector3().fromArray(offset).distanceTo(new THREE.Vector3().fromArray(base).multiplyScalar(scale)) < 1e-6);
                } finally { lease.release(); }
            }
        }
    } finally { assets.destroy(); }
});
