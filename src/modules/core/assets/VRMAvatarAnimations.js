// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { vrmNormalizedRotation } from './VRMPose.js';
import { builtinEmoteClip } from './VRMEmoteClips.js';

export const VRM_AVATAR_CLIPS = Object.freeze({
    idle: 'Grid Avatar / Idle',
    walk: 'Grid Avatar / Walk',
    crouch: 'Grid Avatar / Crouch',
    crouchWalk: 'Grid Avatar / Crouch Walk',
    run: 'Grid Avatar / Run',
    jump: 'Grid Avatar / Jump',
    takeoff: 'Grid Avatar / Takeoff',
    fall: 'Grid Avatar / Fall',
    land: 'Grid Avatar / Land',
    fly: 'Grid Avatar / Fly',
    thinking: 'Grid Avatar / Thinking',
    wave: 'Grid Avatar / Wave',
    nod: 'Grid Avatar / Nod',
    shake: 'Grid Avatar / Shake head',
    bow: 'Grid Avatar / Bow',
    cheer: 'Grid Avatar / Cheer'
});

const BONES = ['hips', 'spine', 'chest', 'neck', 'head',
    'leftShoulder', 'rightShoulder', 'leftUpperArm', 'rightUpperArm',
    'leftLowerArm', 'rightLowerArm', 'leftHand', 'rightHand',
    'leftUpperLeg', 'rightUpperLeg', 'leftLowerLeg', 'rightLowerLeg', 'leftFoot', 'rightFoot', 'leftToes', 'rightToes',
    ...['left', 'right'].flatMap(side => ['Thumb', 'Index', 'Middle', 'Ring', 'Little'].flatMap(finger =>
        (finger === 'Thumb' ? ['Metacarpal', 'Proximal', 'Distal'] : ['Proximal', 'Intermediate', 'Distal'])
            .map(joint => `${side}${finger}${joint}`)))];

function locomotionLeg(phase, running) {
    const p = ((phase % 1) + 1) % 1;
    const stance = running ? 0.42 : 0.62;
    const amplitude = running ? 0.72 : 0.42;
    const grounded = p < stance;
    const u = grounded ? p / stance : (p - stance) / (1 - stance);
    const ease = u * u * (3 - 2 * u);
    const hip = grounded ? THREE.MathUtils.lerp(-amplitude, amplitude, ease)
        : THREE.MathUtils.lerp(amplitude, -amplitude, ease);
    const knee = grounded ? 0.07 + (running ? 0.22 : 0.12) * Math.pow(Math.sin(Math.PI * u), 2)
        : 0.07 + (running ? 1.6 : 1.05) * Math.pow(Math.sin(Math.PI * u), 1.3);
    // Keep the foot close to level through support, then roll off the toes.
    const roll = grounded ? THREE.MathUtils.lerp(-0.12, 0.24, ease)
        : THREE.MathUtils.lerp(0.24, -0.12, ease) - 0.12 * Math.sin(Math.PI * u);
    return { hip, knee, foot: -hip - knee + roll, toes: grounded ? -0.3 * Math.pow(u, 4) : -0.3 * Math.pow(1 - u, 3) };
}

// Solve against each avatar's normalized arm lengths instead of assuming
// VRoid proportions. The elbow pole keeps the gesture in front of the torso.
function poseThinkingArm(vrm, phase, fingerContact = false) {
    const humanoid = vrm.humanoid;
    const upper = humanoid.getNormalizedBoneNode('rightUpperArm');
    const lower = humanoid.getNormalizedBoneNode('rightLowerArm');
    const hand = humanoid.getNormalizedBoneNode('rightHand');
    const head = humanoid.getNormalizedBoneNode('head');
    if (!upper || !lower || !hand || !head) return;
    // Work in the model's canonical facing frame, independent of placement,
    // parent rotation and scale. rotateVRM0 contributes the legacy half turn.
    vrm.scene.updateWorldMatrix(true, true);
    const frame = vrm.scene.matrixWorld.clone();
    if (vrm.meta?.metaVersion === '0') frame.multiply(new THREE.Matrix4().makeRotationY(Math.PI));
    const inverse = frame.clone().invert();
    const point = node => node.getWorldPosition(new THREE.Vector3()).applyMatrix4(inverse);
    const shoulder = point(upper);
    const elbow = point(lower);
    const wrist = point(hand);
    const a = shoulder.distanceTo(elbow);
    const b = elbow.distanceTo(wrist);
    if (a < 0.001 || b < 0.001) return;
    const size = (a + b) / 0.5;
    const target = point(head).add(new THREE.Vector3(-0.045, -0.085 + 0.006 * Math.sin(phase), 0.12).multiplyScalar(size));
    const aim = (bone, child, targetPoint) => {
        const origin = bone.getWorldPosition(new THREE.Vector3());
        const from = child.getWorldPosition(new THREE.Vector3()).sub(origin).normalize();
        const to = targetPoint.clone().applyMatrix4(frame).sub(origin).normalize();
        const world = bone.getWorldQuaternion(new THREE.Quaternion());
        world.premultiply(new THREE.Quaternion().setFromUnitVectors(from, to));
        const parent = bone.parent.getWorldQuaternion(new THREE.Quaternion()).invert();
        bone.quaternion.copy(parent.multiply(world));
        bone.updateWorldMatrix(false, true);
    };
    const solve = goal => {
        const axis = goal.clone().sub(shoulder);
        const distance = THREE.MathUtils.clamp(axis.length(), Math.abs(a - b) + 0.001, a + b - 0.001);
        axis.normalize();
        const pole = new THREE.Vector3(-0.22, -0.45, 0.25);
        pole.addScaledVector(axis, -pole.dot(axis)).normalize();
        const along = (a * a - b * b + distance * distance) / (2 * distance);
        const goalElbow = shoulder.clone().addScaledVector(axis, along)
            .addScaledVector(pole, Math.sqrt(Math.max(0, a * a - along * along)));
        aim(upper, lower, goalElbow);
        aim(lower, hand, shoulder.clone().addScaledVector(axis, distance));
    };
    solve(target);
    const distal = humanoid.getNormalizedBoneNode('rightIndexDistal');
    const middle = humanoid.getNormalizedBoneNode('rightIndexIntermediate');
    if (fingerContact && distal && middle) {
        // The wrist alone is not a contact point: a long index finger can
        // reach through the mouth. Fit its pad just in front of the chin,
        // including the last phalanx beyond the final humanoid joint.
        const contact = point(head).add(new THREE.Vector3(0.005, -0.035, 0.14).multiplyScalar(size));
        for (let i = 0; i < 6; i++) {
            const tip = point(distal);
            tip.addScaledVector(tip.clone().sub(point(middle)), 0.75);
            const error = contact.clone().sub(tip);
            if (error.length() < 0.0005 * size) break;
            solve(point(hand).add(error));
        }
    }
}

/** Bake the existing hand-to-chin solver as a canonical, upper-body emote.
 * The pose is fitted to this avatar once; peers retarget the resulting pose. */
export function createVRMThinkingEmote(vrm) {
    const humanoid = vrm.humanoid, saved = humanoid.getNormalizedPose();
    const names = ['neck', 'head', 'rightShoulder', 'rightUpperArm', 'rightLowerArm', 'rightHand'];
    const values = new Map(names.map(name => [name, []])), times = [], duration = 6;
    const rotation = (x, y, z) => vrmNormalizedRotation(vrm, x, y, z);
    const grip = [];
    for (const finger of ['Index', 'Middle', 'Ring', 'Little']) {
        const bends = finger === 'Index' ? [0.25, 0.4, 0.35] : [0.9, 1.1, 0.7];
        for (const [i, joint] of ['Proximal', 'Intermediate', 'Distal'].entries()) {
            grip.push([`right${finger}${joint}`, new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, bends[i])).toArray()]);
        }
    }
    try {
        for (let i = 0; i <= 144; i++) {
            const phase = i / 144 * Math.PI * 2, breath = Math.sin(phase * 2);
            humanoid.resetNormalizedPose();
            humanoid.setNormalizedPose({
                neck: { rotation: rotation(0.045 + 0.015 * breath, -0.025, -0.055) },
                head: { rotation: rotation(-0.035 + 0.018 * breath, -0.055 + 0.045 * Math.sin(phase), -0.045 + 0.012 * breath) },
                rightShoulder: { rotation: rotation(0, -0.02, 0.025) },
                rightUpperArm: { rotation: rotation(-0.015, 0.06, 1.30 - 0.012 * breath) },
                rightLowerArm: { rotation: rotation(0, 0.2, 0.16) },
                rightHand: { rotation: rotation(0.22, -0.18, 0.15) }
            });
            humanoid.setNormalizedPose(Object.fromEntries(grip.map(([name, q]) => [name,
                { rotation: vrm.meta?.metaVersion === '0' ? [-q[0], q[1], -q[2], q[3]] : q }])));
            poseThinkingArm(vrm, phase, true);
            const pose = humanoid.getNormalizedPose();
            times.push(i / 144 * duration);
            for (const name of names) {
                const q = [...(pose[name]?.rotation || [0, 0, 0, 1])];
                if (vrm.meta?.metaVersion === '0') { q[0] *= -1; q[2] *= -1; }
                values.get(name).push(...q);
            }
        }
    } finally {
        humanoid.setNormalizedPose(saved);
        vrm.scene.updateWorldMatrix(true, true);
    }
    const tracks = [...values].map(([name, samples]) => [name,
        new THREE.QuaternionKeyframeTrack(name, times, samples).createInterpolant()]);
    return { duration, sample(time) { return { bones: [...tracks.map(([name, track]) => [name, Array.from(track.evaluate(time))]), ...grip], expressions: [], hips: null }; } };
}

/** Bake a few small humanoid clips once, then use Grid's ordinary mixer,
 * cross-fades and playback replication. Normalized poses make VRM 0/1 rigs
 * agree; tracks target raw bones so the mixer retains animation ownership. */
export function createVRMAvatarAnimations(vrm) {
    const humanoid = vrm?.humanoid;
    if (!humanoid) return [];
    const normalized = humanoid.getNormalizedPose();
    const raw = humanoid.getRawPose();
    const autoUpdate = humanoid.autoUpdateHumanBones;
    const rotation = (x, y, z) => vrmNormalizedRotation(vrm, x, y, z);
    const nodes = BONES.map(name => [name, humanoid.getRawBoneNode(name)]).filter(([, node]) => node);
    const clips = [];
    vrm.scene.updateWorldMatrix(true, true);
    const modelPoint = node => vrm.scene.worldToLocal(node.getWorldPosition(new THREE.Vector3()));
    const feet = ['leftFoot', 'rightFoot'].map(name => humanoid.getRawBoneNode(name)).filter(Boolean);
    const restAnkleY = feet.length ? feet.reduce((sum, foot) => sum + modelPoint(foot).y, 0) / feet.length : 0;
    try {
        humanoid.autoUpdateHumanBones = true;
        const emotes = new Map(['wave', 'nod', 'shake', 'bow', 'cheer'].map(id => [id, builtinEmoteClip(id)]));
        emotes.set('thinking', createVRMThinkingEmote(vrm));
        for (const [mode, duration] of [['idle', 8], ...[...emotes].map(([id, clip]) => [id, clip.duration]), ['walk', 1], ['crouch', 4], ['crouchWalk', 1.2], ['run', 0.65], ['jump', 1], ['takeoff', 0.18], ['fall', 1.2], ['land', 0.22], ['fly', 4]]) {
            const times = [];
            const values = new Map(nodes.map(([name]) => [name, []]));
            const hipPositions = [];
            const emote = emotes.get(mode);
            const expressionValues = new Map();
            const steps = Math.max(8, Math.ceil(duration * 24));
            for (let i = 0; i <= steps; i++) {
                const t = i / steps;
                const breath = Math.sin(t * Math.PI * 4);
                const sway = Math.sin(t * Math.PI * 2);
                humanoid.resetNormalizedPose();
                // A quiet, asymmetric stance: arms hang near the torso rather
                // than an A-pose, elbows stay soft, and one knee is unlocked.
                // Keep the leg pose steady so breathing does not slide feet.
                humanoid.setNormalizedPose({
                    hips: { position: [0, 0, 0], rotation: rotation(0, 0.025, 0.018) },
                    spine: { rotation: rotation(0.018 + 0.012 * breath, -0.015, -0.018 + 0.009 * sway) },
                    chest: { rotation: rotation(-0.018 - 0.014 * breath, 0.008 * sway, -0.006 * sway) },
                    neck: { rotation: rotation(0, 0, 0) },
                    head: { rotation: rotation(0.018 * breath, 0.045 * sway, 0.015 * sway) },
                    leftShoulder: { rotation: rotation(0, 0.015, -0.035) },
                    rightShoulder: { rotation: rotation(0, -0.02, 0.025) },
                    leftUpperArm: { rotation: rotation(0.025, -0.08, -1.34 + 0.015 * breath) },
                    rightUpperArm: { rotation: rotation(-0.015, 0.06, 1.30 - 0.012 * breath) },
                    leftLowerArm: { rotation: rotation(0, -0.24, -0.12) },
                    rightLowerArm: { rotation: rotation(0, 0.20, 0.16) },
                    leftHand: { rotation: rotation(0.04, 0.025, -0.06) },
                    rightHand: { rotation: rotation(0.035, -0.02, 0.07) },
                    leftUpperLeg: { rotation: rotation(-0.015, 0, -0.018) },
                    leftLowerLeg: { rotation: rotation(0.03, 0, 0) },
                    leftFoot: { rotation: rotation(-0.015, 0, 0) },
                    rightUpperLeg: { rotation: rotation(-0.055, -0.015, -0.018) },
                    rightLowerLeg: { rotation: rotation(0.11, 0, 0) },
                    rightFoot: { rotation: rotation(-0.055, 0.015, 0) }
                });
                if (['walk', 'run', 'jump', 'takeoff', 'fall', 'land', 'fly'].includes(mode)) {
                    const jumping = !['walk', 'run'].includes(mode);
                    const stride = jumping ? 0 : Math.sin(t * Math.PI * 2);
                    const amplitude = mode === 'run' ? 0.85 : 0.45;
                    humanoid.setNormalizedPose({
                        hips: { rotation: rotation(jumping ? -0.12 : mode === 'run' ? 0.12 : 0, 0, 0) },
                        leftUpperLeg: { rotation: rotation(jumping ? -0.45 : stride * amplitude, 0, 0) },
                        rightUpperLeg: { rotation: rotation(jumping ? -0.35 : -stride * amplitude, 0, 0) },
                        leftLowerLeg: { rotation: rotation(jumping ? 0.8 : Math.max(0, -stride) * amplitude * 1.5, 0, 0) },
                        rightLowerLeg: { rotation: rotation(jumping ? 0.7 : Math.max(0, stride) * amplitude * 1.5, 0, 0) },
                        leftFoot: { rotation: rotation(0, 0, 0) },
                        rightFoot: { rotation: rotation(0, 0, 0) },
                        leftUpperArm: { rotation: rotation(jumping ? -0.4 : -stride * amplitude * 0.6, 0, -1.34) },
                        rightUpperArm: { rotation: rotation(jumping ? -0.4 : stride * amplitude * 0.6, 0, 1.34) }
                    });
                }
                if (mode === 'walk' || mode === 'run') {
                    const running = mode === 'run';
                    const left = locomotionLeg(t, running), right = locomotionLeg(t + 0.5, running);
                    const phase = t * Math.PI * 2;
                    const twist = 0.04 * Math.sin(phase);
                    humanoid.setNormalizedPose({
                        hips: { position: [0.01 * Math.sin(phase), 0.012 * (1 - Math.cos(phase * 2)), 0], rotation: rotation(running ? 0.08 : 0.015, twist, 0.018 * Math.sin(phase)) },
                        spine: { rotation: rotation(running ? 0.06 : 0.01, -twist * 0.65, -0.012 * Math.sin(phase)) },
                        leftUpperLeg: { rotation: rotation(left.hip, 0, -0.015) },
                        rightUpperLeg: { rotation: rotation(right.hip, 0, 0.015) },
                        leftLowerLeg: { rotation: rotation(left.knee, 0, 0) },
                        rightLowerLeg: { rotation: rotation(right.knee, 0, 0) },
                        leftFoot: { rotation: rotation(left.foot, 0, 0) },
                        rightFoot: { rotation: rotation(right.foot, 0, 0) },
                        leftToes: { rotation: rotation(left.toes, 0, 0) },
                        rightToes: { rotation: rotation(right.toes, 0, 0) },
                        leftUpperArm: { rotation: rotation(-left.hip * 0.65, -0.06, -1.34) },
                        rightUpperArm: { rotation: rotation(-right.hip * 0.65, 0.06, 1.34) },
                        leftLowerArm: { rotation: rotation(0, running ? -0.85 : -0.22, -0.1) },
                        rightLowerArm: { rotation: rotation(0, running ? 0.85 : 0.22, 0.1) }
                    });
                }
                if (['takeoff', 'fall', 'land', 'fly'].includes(mode)) {
                    const impact = mode === 'land' ? Math.sin(Math.PI * t) : mode === 'takeoff' ? 1 - t : 0;
                    const floating = mode === 'fly';
                    humanoid.setNormalizedPose({
                        hips: { rotation: rotation(0.1 * impact, 0, 0) },
                        spine: { rotation: rotation(0.12 * impact, 0, 0) },
                        leftUpperLeg: { rotation: rotation(-0.45 * impact - (floating ? 0.15 : 0.08), 0, -0.04) },
                        rightUpperLeg: { rotation: rotation(-0.35 * impact - (floating ? 0.1 : 0.04), 0, 0.04) },
                        leftLowerLeg: { rotation: rotation(0.8 * impact + 0.18, 0, 0) },
                        rightLowerLeg: { rotation: rotation(0.7 * impact + 0.12, 0, 0) },
                        leftUpperArm: { rotation: rotation(-0.15, 0, floating ? -1.05 : -1.15) },
                        rightUpperArm: { rotation: rotation(-0.15, 0, floating ? 1.05 : 1.15) }
                    });
                }
                if (mode === 'crouch' || mode === 'crouchWalk') {
                    const stride = mode === 'crouchWalk' ? 0.16 * Math.sin(t * Math.PI * 2) : 0;
                    humanoid.setNormalizedPose({
                        hips: { rotation: rotation(0, 0, 0) },
                        spine: { rotation: rotation(0.18, 0, 0) },
                        chest: { rotation: rotation(-0.08, 0, 0) },
                        leftUpperLeg: { rotation: rotation(-0.85 + stride, 0, -0.035) },
                        rightUpperLeg: { rotation: rotation(-0.85 - stride, 0, 0.035) },
                        leftLowerLeg: { rotation: rotation(1.7 - stride, 0, 0) },
                        rightLowerLeg: { rotation: rotation(1.7 + stride, 0, 0) },
                        leftFoot: { rotation: rotation(-0.85, 0, 0) },
                        rightFoot: { rotation: rotation(-0.85, 0, 0) }
                    });
                }
                if (emote) {
                    const frame = emote.sample(t * duration);
                    // The automatic Thinking loop is continuous. One-shot
                    // gestures ease to the resting stance at their boundaries.
                    const ramp = mode === 'thinking' ? 1 : Math.min(1, t * duration / 0.2, (1 - t) * duration / 0.2);
                    const weight = ramp * ramp * (3 - 2 * ramp);
                    const base = humanoid.getNormalizedPose();
                    humanoid.setNormalizedPose(Object.fromEntries(frame.bones.map(([name, value]) => {
                        const target = new THREE.Quaternion().fromArray(value);
                        if (vrm.meta?.metaVersion === '0') { target.x *= -1; target.z *= -1; }
                        const q = new THREE.Quaternion().fromArray(base[name]?.rotation || [0, 0, 0, 1]).slerp(target, weight);
                        return [name, { rotation: q.toArray() }];
                    })));
                    for (const [name, value] of frame.expressions) {
                        if (!expressionValues.has(name)) expressionValues.set(name, []);
                        expressionValues.get(name).push(value * weight);
                    }
                }
                humanoid.update();
                if ((mode === 'crouch' || mode === 'crouchWalk') && feet.length) {
                    // Lower the pelvis by the bend's actual shortening, keeping
                    // the ankles on the ground for both VRM0 and VRM1 proportions.
                    vrm.scene.updateWorldMatrix(true, true);
                    const ankleY = feet.reduce((sum, foot) => sum + modelPoint(foot).y, 0) / feet.length;
                    const hips = humanoid.getRawBoneNode('hips');
                    if (hips?.parent) {
                        const target = modelPoint(hips); target.y -= ankleY - restAnkleY;
                        hips.position.copy(hips.parent.worldToLocal(vrm.scene.localToWorld(target)));
                        hips.updateMatrix();
                    }
                }
                times.push(t * duration);
                for (const [name, node] of nodes) values.get(name).push(...node.quaternion.toArray());
                const hips = humanoid.getRawBoneNode('hips');
                if (hips) hipPositions.push(...hips.position.toArray());
            }
            const tracks = nodes.map(([name, node]) => new THREE.QuaternionKeyframeTrack(
                `${node.uuid}.quaternion`, times, values.get(name)
            ));
            const hips = humanoid.getRawBoneNode('hips');
            if (hips) tracks.push(new THREE.VectorKeyframeTrack(`${hips.uuid}.position`, times, hipPositions));
            const blink = vrm.expressionManager?.getExpressionTrackName('blink');
            // Short locomotion loops must close the second blink before
            // their final key, keeping expression times ordered and in range.
            const blinkDuration = Math.min(0.2, duration * 0.24);
            if (blink) tracks.push(new THREE.NumberKeyframeTrack(blink,
                [0, duration * 0.28, duration * 0.28 + blinkDuration * 0.4, duration * 0.28 + blinkDuration,
                    duration * 0.74, duration * 0.74 + blinkDuration * 0.4, duration * 0.74 + blinkDuration, duration],
                [0, 0, 1, 0, 0, 1, 0, 0]));
            const happy = vrm.expressionManager?.getExpressionTrackName('happy');
            if (happy && !expressionValues.has('happy')) tracks.push(new THREE.NumberKeyframeTrack(happy,
                [0, duration / 2, duration], [0.06, 0.1, 0.06]));
            const lookUp = vrm.expressionManager?.getExpressionTrackName('lookUp');
            if (lookUp) tracks.push(new THREE.NumberKeyframeTrack(lookUp,
                [0, duration * 0.35, duration * 0.6, duration], mode === 'thinking' ? [0.06, 0.22, 0.12, 0.06] : [0, 0, 0, 0]));
            for (const [name, samples] of expressionValues) {
                const target = vrm.expressionManager?.getExpressionTrackName(name);
                if (target) tracks.push(new THREE.NumberKeyframeTrack(target, times, samples));
            }
            clips.push(new THREE.AnimationClip(VRM_AVATAR_CLIPS[mode], duration, tracks));
        }
    } finally {
        humanoid.setNormalizedPose(normalized);
        humanoid.setRawPose(raw);
        humanoid.autoUpdateHumanBones = autoUpdate;
        vrm.scene.updateMatrixWorld(true);
    }
    return clips;
}
