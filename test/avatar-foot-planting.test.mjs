// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { AvatarFootPlanting, createAvatarFootGroundSampler } from '../src/modules/core/presence/AvatarFootPlanting.js';
import { acquireAvatarModel } from '../src/modules/core/presence/AvatarModel.js';
import { AssetManager } from '../src/modules/core/assets/AssetManager.js';
import { getModelAssetHumanoidBones } from '../src/modules/core/assets/ModelAssetLoader.js';
import { avatarTrackingPreset } from '../shared/avatar-tracking.js';
import { makeMinimalVRMBlob } from './helpers/vrm-fixture.mjs';
globalThis.ProgressEvent ||= class {};

function surface() {
    const support = { matrix: new THREE.Matrix4(), enabled: true, layer: 1, query: {}, extent: Infinity };
    const sample = (point, root, height) => {
        if (!support.enabled) return null;
        const origin = new THREE.Vector3().setFromMatrixPosition(support.matrix);
        const normal = new THREE.Vector3(0, 1, 0).transformDirection(support.matrix);
        if (normal.y < 0.65) return null;
        const y = origin.y - (normal.x * (point.x - origin.x) + normal.z * (point.z - origin.z)) / normal.y;
        const contact = new THREE.Vector3(point.x, y, point.z);
        if (Math.abs(y - root.y) > height * 0.3 || contact.clone().applyMatrix4(support.matrix.clone().invert()).length() > support.extent) return null;
        return { point: contact, normal, id: 'ground', frame: support.matrix.clone() };
    };
    sample.supportFrame = () => support.enabled ? support.matrix.clone() : null;
    sample.environment = () => ({ layer: support.layer, query: support.query });
    return { support, sample };
}

function rig(height = 1.7) {
    const root = new THREE.Group(), hips = new THREE.Object3D(), bones = new Map([['hips', hips]]);
    root.add(hips); hips.position.y = 0.9;
    root.scale.setScalar(height / 1.7);
    for (const [side, x] of [['left', 0.14], ['right', -0.14]]) {
        const upper = new THREE.Object3D(), lower = new THREE.Object3D(), foot = new THREE.Object3D();
        hips.add(upper); upper.add(lower); lower.add(foot);
        upper.position.set(x, -0.05, 0); lower.position.y = -0.4; foot.position.y = -0.4;
        bones.set(side + 'UpperLeg', upper); bones.set(side + 'LowerLeg', lower); bones.set(side + 'Foot', foot);
    }
    const ground = surface(), ik = new AvatarFootPlanting(root, bones, ground.sample, height);
    const step = (options = {}, phase = 0) => {
        ik.restore();
        // A changing base proves that locks survive both animation and root movement.
        hips.rotation.y = Math.sin(phase * Math.PI * 2) * 0.1;
        for (const side of ['left', 'right']) {
            bones.get(side + 'UpperLeg').rotation.x = Math.sin(phase * Math.PI * 2) * 0.3;
            bones.get(side + 'LowerLeg').rotation.x = 0.25;
        }
        ik.update(1 / 60, { enabled: true, grounded: true, motion: 'idle', phase, frequency: 2, ...options });
        return ik.getStatus();
    };
    return { root, hips, bones, ik, ...ground, step };
}

for (const height of [0.8, 1.7, 2.4]) test(`support feet hold world position at ${height}m while the animated root walks and runs`, () => {
    for (const speed of [1, 6, 15]) {
        const f = rig(height), direction = new THREE.Vector3(0.6, 0, -0.8);
        f.root.rotation.y = -0.7; f.root.position.set(8, 2, -5); f.support.matrix.makeTranslation(0, 2, 0);
        const anchors = new Map(); let contacts = 0, holds = 0, lifted = 0, maxError = 0;
        const frequency = f.ik.cadence(speed, speed > 6 ? 'run' : 'walk');
        for (let i = 0; i < 240; i++) {
            f.root.position.addScaledVector(direction, speed / 60);
            const state = f.step({ motion: speed > 6 ? 'run' : 'walk', velocity: direction.clone().multiplyScalar(speed), frequency }, i / 60 * frequency);
            for (const foot of state.feet) {
                const point = f.bones.get(foot.side + 'Foot').getWorldPosition(new THREE.Vector3());
                if (!foot.planted) { anchors.delete(foot.side); if (point.y > 2 + height * 0.045) lifted++; continue; }
                contacts++; maxError = Math.max(maxError, point.distanceTo(new THREE.Vector3(foot.target.x, foot.target.y, foot.target.z)));
                const previous = anchors.get(foot.side);
                if (previous) { holds++; assert.ok(point.distanceTo(previous) < 1e-5, 'a supporting ankle must not slide with the root or mixer'); }
                anchors.set(foot.side, point);
            }
        }
        assert.ok(contacts > 15, `must plant repeatedly at ${speed}m/s, got ${contacts}`);
        if (speed / height < 10) assert.ok(holds > 10, `must hold consecutive frames while within reach at ${speed}m/s, got ${holds}`);
        assert.ok(lifted > 20, 'swing feet clear the ground');
        assert.ok(maxError < 1e-5);
        f.ik.restore(); assert.equal(f.hips.position.y, 0.9, 'restore never accumulates pelvis offset');
    }
});

test('flat standing preserves hip height and nearly straight knees, including the controller floor clearance', () => {
    for (const height of [0.8, 1.7, 2.4]) for (const clearance of [0, 0.02]) {
        const f = rig(height); f.root.position.y = clearance;
        for (let i = 0; i < 90; i++) {
            f.ik.restore();
            f.ik.update(1 / 60, { enabled: true, grounded: true, motion: 'idle' });
            const state = f.ik.getStatus();
            assert.ok(state.feet.every(foot => foot.planted));
            assert.ok(state.pelvisOffset < height * 0.005, 'standing must not receive a fixed crouch offset');
            for (const side of ['left', 'right']) {
                const point = name => f.bones.get(side + name).getWorldPosition(new THREE.Vector3());
                const knee = point('LowerLeg'), a = knee.clone().sub(point('UpperLeg')), b = point('Foot').sub(knee);
                assert.ok(a.angleTo(b) < 0.15, 'a flat standing leg should stay close to its straight authored pose');
                assert.ok(Math.abs(point('Foot').y - (clearance + height / 1.7 * 0.05)) < 1e-5);
            }
        }
        assert.ok(Math.abs(f.hips.position.y - 0.9) < 0.005);
    }
});

test('stopping and turning close the stride with small steps instead of retaining a split stance or crouch', () => {
    const f = rig(); const velocity = new THREE.Vector3(0, 0, -6), frequency = f.ik.cadence(6);
    for (let i = 0; i < 100; i++) {
        f.root.position.addScaledVector(velocity, 1 / 60);
        f.step({ motion: 'walk', velocity, frequency }, i / 60 * frequency);
    }
    const previous = new Map(); let largestStep = 0;
    for (let i = 0; i < 120; i++) {
        const state = f.step();
        for (const foot of state.feet) {
            const point = f.bones.get(foot.side + 'Foot').getWorldPosition(new THREE.Vector3());
            if (previous.has(foot.side)) largestStep = Math.max(largestStep, point.distanceTo(previous.get(foot.side)));
            previous.set(foot.side, point);
        }
    }
    assert.ok(largestStep < 0.08, 'stopping must settle over several frames instead of snapping the feet');
    for (const angle of [0, 0.8]) {
        f.root.rotation.y = angle;
        for (let i = 0; i < 90; i++) f.step();
        assert.ok(f.ik.getStatus().feet.every(foot => foot.planted));
        assert.ok(f.ik.getStatus().pelvisOffset < 0.01, 'idle recovers the standing height');
        for (const leg of f.ik.legs) {
            const rest = leg.rest.clone().applyMatrix4(f.root.matrixWorld);
            assert.ok(leg.foot.getWorldPosition(new THREE.Vector3()).distanceTo(rest) < 0.015, 'both feet return under the hips');
        }
    }
});

test('grounded idle contacts follow a translated and rotated support, and respect its slope', () => {
    const f = rig(); f.step();
    const local = new Map(f.ik.getStatus().feet.map(foot => [foot.side,
        f.bones.get(foot.side + 'Foot').getWorldPosition(new THREE.Vector3())]));
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.07, 0.2, 0.04));
    f.support.matrix.compose(new THREE.Vector3(0.05, 0.04, -0.03), q, new THREE.Vector3(1, 1, 1));
    f.root.position.set(0.05, 0.04, -0.03);
    const state = f.step();
    for (const foot of state.feet) {
        assert.equal(foot.planted, true);
        const node = f.bones.get(foot.side + 'Foot');
        assert.ok(node.getWorldPosition(new THREE.Vector3()).distanceTo(local.get(foot.side).applyMatrix4(f.support.matrix)) < 1e-5);
        const normal = new THREE.Vector3(0, 1, 0).applyQuaternion(node.getWorldQuaternion(new THREE.Quaternion()));
        assert.ok(normal.distanceTo(new THREE.Vector3(0, 1, 0).applyQuaternion(q)) < 1e-5);
    }
    assert.deepEqual(f.root.position.toArray(), [0.05, 0.04, -0.03], 'IK only moves the visual rig');
});

test('missing support, finite edges, jumps, flight, toggles and root/environment changes release stale locks', () => {
    const f = rig();
    assert.ok(f.step().feet.every(foot => foot.planted));
    for (const options of [{ grounded: false }, { motion: 'jump' }, { motion: 'fly' }, { enabled: false }]) {
        assert.equal(f.step(options).active, false); assert.equal(f.ik.base.size, 0);
        assert.ok(f.step().feet.every(foot => foot.planted));
    }
    const old = f.ik.getStatus().feet[0].target;
    f.root.position.x += 10;
    assert.ok(f.step().feet.every(foot => foot.planted && foot.target.x > old.x + 9), 'teleports replant near the new root');
    f.support.enabled = false;
    assert.equal(f.step().active, false); assert.equal(f.hips.position.y, 0.9);
    f.support.enabled = true; f.support.extent = 1;
    assert.equal(f.step().active, false, 'there is no phantom infinite floor outside finite geometry');
    f.support.extent = Infinity;
    f.step(); f.support.layer++; f.support.matrix.makeTranslation(0, 0.1, 0);
    assert.ok(f.step().feet.every(foot => foot.planted && foot.target.y > 0.1), 'a layer change discards old contacts');
    f.support.query = {}; f.support.matrix.makeTranslation(0, 0.2, 0);
    assert.ok(f.step().feet.every(foot => foot.planted && foot.target.y > 0.2), 'physics reload discards old support frames');
    f.ik.restore(); f.ik.reset(); assert.equal(f.ik.base.size, 0);
});

test('ground sampler uses bounded permission-filtered physics queries and resolves reloaded modules live', () => {
    let layer = 2, queries = 0;
    const proxy = { enabled: true, trigger: false, metadata: {}, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } };
    let physics = { query: {}, api: { getProxy: () => proxy, raycast(options, out) {
        queries++; assert.equal(options.triggers, 'exclude'); assert.equal(options.maxResults, 4);
        assert.ok(options.maxDistance < 2); assert.equal(options.activeLayerOnly, undefined);
        assert.equal(options.predicate({ walkable: false }), false);
        out.length = 0; out.push({ proxyId: 'ground', point: { x: 0, y: 0, z: 0 }, normal: { x: 0, y: 1, z: 0 } }); return out;
    } } };
    const sample = createAvatarFootGroundSampler({ modules: { get: id => id === 'core.physics' ? physics : { api: { getActiveLayer: () => layer } } } });
    assert.equal(sample(new THREE.Vector3(), new THREE.Vector3(), 1.7).id, 'ground');
    proxy.metadata.walkable = false; assert.equal(sample(new THREE.Vector3(), new THREE.Vector3(), 1.7), null);
    const prior = sample.environment(); layer++; physics = null;
    assert.equal(sample(new THREE.Vector3(), new THREE.Vector3(), 1.7), null);
    assert.equal(sample.supportFrame('ground'), null); assert.notDeepEqual(sample.environment(), prior);
    assert.equal(queries, 2);
    physics = { api: { getProxy() { throw new Error('disposed'); }, raycast() { throw new Error('disposed'); } } };
    assert.equal(sample(new THREE.Vector3(), new THREE.Vector3(), 1.7), null);
    assert.equal(sample.supportFrame('ground'), null, 'dependency teardown must not break presence updates');
});

test('scaled avatar leases retain grounded contacts, reachable swings and their player root', async () => {
    const assets = new AssetManager({ modules: { get: () => null } });
    const blob = makeMinimalVRMBlob({ hierarchy: true, fullBodyBounds: true });
    const hash = Buffer.from(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())).toString('hex');
    const settings = avatarTrackingPreset('upperBody');
    const physics = { query: {}, api: {
        getProxy: () => ({ enabled: true, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } }),
        raycast({ origin }, out) { out.length = 0; out.push({ proxyId: 'ground', point: { x: origin.x, y: 0, z: origin.z }, normal: { x: 0, y: 1, z: 0 } }); return out; }
    } };
    const grid = { modules: { get: id => ({
        'core.assets': { api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } },
        'core.presence': { api: { getTrackingSettings: () => settings } },
        'core.scene': { walkMode: true, walkGrounded: true, viewMode: 'spatial' },
        'core.physics': physics
    })[id] } };
    try {
        for (const scale of [0.25, 0.5, 2, 4]) {
            const lease = await acquireAvatarModel(grid, { kind: 'vrm', hash, size: blob.size, height: 1.7, scale }, blob, { own: true });
            try {
                const bones = new Map(getModelAssetHumanoidBones(lease.model).map(({ name, node }) => [name, node]));
                for (let i = 0; i < 90; i++) lease.update(1 / 60, 'idle', { x: 0, y: 0, z: 0 });
                assert.ok(lease.getFootPlantingState().feet.every(foot => foot.planted));
                const stance = new Map(['left', 'right'].map(side => [side, bones.get(side + 'Foot').getWorldPosition(new THREE.Vector3()).y]));
                let contacts = 0, lift = 0;
                for (let i = 0; i < 180; i++) {
                    lease.group.position.z -= 3 * scale / 60;
                    const root = lease.group.position.clone();
                    lease.update(1 / 60, 'walk', { x: 0, y: 0, z: -3 * scale });
                    assert.deepEqual(lease.group.position, root, 'scaled planting cannot translate the player');
                    for (const foot of lease.getFootPlantingState().feet) {
                        assert.ok(foot.error < 1e-5, 'scaled swing targets stay within leg reach');
                        if (foot.planted) contacts++;
                        else lift = Math.max(lift, bones.get(foot.side + 'Foot').getWorldPosition(new THREE.Vector3()).y - stance.get(foot.side));
                    }
                }
                assert.ok(contacts > 15, `scale ${scale} retains ground contacts`);
                assert.ok(lift > 1.7 * scale * 0.03, `scale ${scale} keeps proportional foot clearance`);
            } finally { lease.release(); }
        }
    } finally { assets.destroy(); }
});

test('a full-body emote owns moving legs, suspends planting and releases them on stop', async () => {
    const assets = new AssetManager({ modules: { get: () => null } });
    const blob = makeMinimalVRMBlob({ hierarchy: true, fullBodyBounds: true });
    const hash = Buffer.from(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())).toString('hex');
    const settings = avatarTrackingPreset('upperBody');
    const rotation = new THREE.Quaternion().setFromEuler(new THREE.Euler(-1.1, 0.1, 0));
    let frame = { id: 'roll', weight: 1, body: 'full', bones: [['leftUpperLeg', rotation.toArray()]], expressions: [], hips: [0, -0.4, 0] };
    const grid = { modules: { get: id => ({
        'core.assets': { api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } },
        'core.presence': { api: { getTrackingSettings: () => settings, getEmoteFrame: () => frame } },
        'core.scene': { walkMode: true, walkGrounded: true, viewMode: 'spatial' },
        'core.physics': { query: {}, api: {
            getProxy: () => ({ enabled: true, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } }),
            raycast({ origin }, out) { out.length = 0; out.push({ proxyId: 'ground', point: { x: origin.x, y: 0, z: origin.z }, normal: { x: 0, y: 1, z: 0 } }); return out; }
        } }
    })[id] } };
    const lease = await acquireAvatarModel(grid, { kind: 'vrm', hash, size: blob.size, height: 1.7 }, blob, { own: true });
    try {
        const bones = new Map(getModelAssetHumanoidBones(lease.model).map(({ name, node }) => [name, node]));
        for (const motion of ['walk', 'run', 'jump', 'crouch', 'crouchWalk']) {
            for (let i = 0; i < 90; i++) {
                lease.group.position.z -= 0.05;
                const root = lease.group.position.clone();
                lease.update(1 / 60, motion, { x: 0, y: 0, z: -3 });
                assert.deepEqual(lease.group.position, root, 'emote does not move the player root');
            }
            assert.ok(bones.get('leftUpperLeg').quaternion.angleTo(rotation) < 0.001, motion + ' yields to the emote');
            assert.equal(lease.getFootPlantingState().active, false, 'IK cannot straighten the roll pose');
        }
        frame = null;
        for (let i = 0; i < 180; i++) lease.update(1 / 60, 'idle', { x: 0, y: 0, z: 0 });
        assert.ok(lease.getFootPlantingState().feet.every(foot => foot.planted));
        assert.ok(bones.get('leftUpperLeg').quaternion.angleTo(rotation) > 0.5, 'normal stance returns after the emote');
    } finally { lease.release(); assets.destroy(); }
});

for (const legacy of [false, true]) test(`VRM${legacy ? 0 : 1} local lease plants over upper-body tracking and yields to tracked legs`, async () => {
    const assets = new AssetManager({ modules: { get: () => null } });
    const blob = makeMinimalVRMBlob({ hierarchy: true, legacy, fullBodyBounds: true });
    const hash = Buffer.from(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())).toString('hex');
    let settings = avatarTrackingPreset('upperBody');
    const physics = { query: {}, api: {
        getProxy: () => ({ enabled: true, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } }),
        raycast({ origin }, out) { out.length = 0; out.push({ proxyId: 'ground', point: { x: origin.x, y: 0, z: origin.z }, normal: { x: 0, y: 1, z: 0 } }); return out; }
    } };
    const grid = { modules: { get: id => ({
        'core.assets': { api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } },
        'core.presence': { api: { getTrackingSettings: () => settings } },
        'core.scene': { walkMode: true, walkGrounded: true, viewMode: 'spatial' },
        'core.physics': physics
    })[id] } };
    const selection = { kind: 'vrm', hash, size: blob.size, height: 1.7 };
    const lease = await acquireAvatarModel(grid, selection, blob, { own: true });
    const remote = await acquireAvatarModel(grid, selection, blob);
    const bones = new Map(getModelAssetHumanoidBones(lease.model).map(({ name, node }) => [name, node]));
    const rotation = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.2, 0.3, 0.4));
    const frame = { bones: [['leftUpperArm', rotation.toArray()], ['leftUpperLeg', [0, 0, 0, 1]]], expressions: [] };
    try {
        // Starts, liftoff and touchdown need continuity too. A contact-only
        // check missed metre-ahead swing targets and fallback-to-clip snaps.
        for (const fps of [30, 60, 120]) {
            for (let i = 0; i < fps; i++) lease.update(1 / fps, 'idle', { x: 0, y: 0, z: 0 });
            let contacts = 0, held = 0, swing = 0, straight = 0, peakBend = 0;
            const previous = new Map();
            for (let i = 0; i < fps * 3; i++) {
                const speed = 6 * Math.min(1, i / fps * 8);
                lease.group.position.z -= speed / fps;
                lease.setTrackingFrame(frame); lease.update(1 / fps, 'walk', { x: 0, y: 0, z: -speed });
                for (const foot of lease.getFootPlantingState().feet) {
                    const point = name => bones.get(foot.side + name).getWorldPosition(new THREE.Vector3());
                    const ankle = point('Foot'), knee = point('LowerLeg');
                    const prior = previous.get(foot.side);
                    assert.ok(foot.error < 1e-5, 'moving targets remain reachable instead of locking the leg straight');
                    if (prior) assert.ok(ankle.distanceTo(prior.point) < (speed + 1.7 * 3) / fps,
                        `a foot must not teleport between support and swing at ${fps}fps`);
                    if (foot.planted) {
                        contacts++; assert.ok(ankle.distanceTo(new THREE.Vector3(foot.target.x, foot.target.y, foot.target.z)) < 1e-5);
                        if (prior?.planted) { held++; assert.ok(ankle.distanceTo(prior.point) < 1e-5); }
                    } else {
                        const bend = knee.clone().sub(point('UpperLeg')).angleTo(ankle.clone().sub(knee));
                        swing++; if (bend < 0.2) straight++;
                        peakBend = Math.max(peakBend, bend);
                    }
                    previous.set(foot.side, { point: ankle, planted: foot.planted });
                }
            }
            assert.ok(contacts > fps * 0.4 && held > fps * 0.1, `real rig must retain contacts: ${contacts}/${held}`);
            assert.ok(peakBend > 0.8 && peakBend < 2, 'swing folds the knee naturally, without a high kick');
            assert.ok(straight / swing < 0.1, 'swing cannot spend most of its time on straight stilt legs');
        }
        for (let i = 0; i < 90; i++) lease.update(1 / 60, 'idle', { x: 0, y: 0, z: 0 });
        assert.ok(lease.getFootPlantingState().feet.every(foot => foot.planted));
        assert.ok(lease.getFootPlantingState().pelvisOffset < 0.01);
        for (const side of ['left', 'right']) {
            const point = name => bones.get(side + name).getWorldPosition(new THREE.Vector3());
            const knee = point('LowerLeg');
            const bend = knee.clone().sub(point('UpperLeg')).angleTo(point('Foot').sub(knee));
            // The authored idle stance is asymmetric, with one knee unlocked.
            assert.ok(bend < 0.3, `real VRM must stand upright after walking: ${side} bend ${bend}, pelvis ${lease.getFootPlantingState().pelvisOffset}`);
        }
        assert.ok(bones.get('leftUpperArm').quaternion.angleTo(rotation) < 0.001, 'foot IK preserves incoming upper-body tracking');
        remote.update(1 / 60, 'walk', { x: 0, z: -6 }); assert.equal(remote.getFootPlantingState().active, false);
        const head = () => bones.get('head').getWorldPosition(new THREE.Vector3()).y;
        const standingHead = head();
        for (let i = 0; i < 60; i++) { lease.setTrackingFrame(frame); lease.update(1 / 60, 'crouch', { x: 0, y: 0, z: 0 }); }
        assert.ok(head() < standingHead - 0.15, 'crouch visibly lowers the torso');
        assert.ok(lease.getFootPlantingState().feet.every(foot => foot.planted && foot.error < 1e-5));
        assert.ok(bones.get('leftUpperArm').quaternion.angleTo(rotation) < 0.01, 'upper-body tracking still wins');
        for (let i = 0; i < 90; i++) lease.update(1 / 60, 'idle', { x: 0, y: 0, z: 0 });
        assert.ok(Math.abs(head() - standingHead) < 0.02, 'standing height recovers after crouch');
        for (let i = 0; i < 60; i++) remote.update(1 / 60, 'crouch', { x: 0, y: 0, z: 0 });
        const remoteBones = new Map(getModelAssetHumanoidBones(remote.model).map(({ name, node }) => [name, node]));
        const point = name => remoteBones.get(name).getWorldPosition(new THREE.Vector3());
        const bend = point('leftLowerLeg').sub(point('leftUpperLeg')).angleTo(point('leftFoot').sub(point('leftLowerLeg')));
        assert.ok(bend > 1.2, 'remote crouch clip keeps bent knees without local IK');
        settings = { ...settings, footPlanting: false };
        lease.update(1 / 60, 'walk', { x: 0, z: -6 }); assert.equal(lease.getFootPlantingState().active, false);
        settings = avatarTrackingPreset('fullBody');
        for (let i = 0; i < 60; i++) { lease.setTrackingFrame(frame); lease.update(1 / 60, 'walk', { x: 0, z: -6 }); }
        assert.equal(lease.getFootPlantingState().active, false);
        assert.ok(bones.get('leftUpperLeg').quaternion.angleTo(new THREE.Quaternion()) < 0.001, 'tracked legs have final input ownership');
        settings = avatarTrackingPreset('upperBody');
        lease.update(1 / 60, 'jump', { x: 0, y: 3, z: -6 }, { grounded: false }); assert.equal(lease.getFootPlantingState().active, false);
        lease.release(); assert.equal(lease.getFootPlantingState().reason, 'released');
    } finally { lease.release(); remote.release(); assets.destroy(); }
});
