import * as THREE from 'three';
import { vrmNormalizedRotation } from './VRMPose.js';

export const VRM_AVATAR_CLIPS = Object.freeze({
    idle: 'Grid Avatar / Idle',
    walk: 'Grid Avatar / Walk',
    run: 'Grid Avatar / Run',
    jump: 'Grid Avatar / Jump',
    takeoff: 'Grid Avatar / Takeoff',
    fall: 'Grid Avatar / Fall',
    land: 'Grid Avatar / Land',
    fly: 'Grid Avatar / Fly',
    thinking: 'Grid Avatar / Thinking',
    wave: 'Grid Avatar / Wave'
});

const BONES = ['hips', 'spine', 'chest', 'neck', 'head',
    'leftShoulder', 'rightShoulder', 'leftUpperArm', 'rightUpperArm',
    'leftLowerArm', 'rightLowerArm', 'leftHand', 'rightHand',
    'leftUpperLeg', 'rightUpperLeg', 'leftLowerLeg', 'rightLowerLeg', 'leftFoot', 'rightFoot'];

// Solve against each avatar's normalized arm lengths instead of assuming
// VRoid proportions. The elbow pole keeps the gesture in front of the torso.
function poseThinkingArm(vrm, phase) {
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
    const axis = target.clone().sub(shoulder);
    const distance = THREE.MathUtils.clamp(axis.length(), Math.abs(a - b) + 0.001, a + b - 0.001);
    axis.normalize();
    const pole = new THREE.Vector3(-0.22, -0.45, 0.25);
    pole.addScaledVector(axis, -pole.dot(axis)).normalize();
    const along = (a * a - b * b + distance * distance) / (2 * distance);
    const goalElbow = shoulder.clone().addScaledVector(axis, along)
        .addScaledVector(pole, Math.sqrt(Math.max(0, a * a - along * along)));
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
    aim(upper, lower, goalElbow);
    aim(lower, hand, shoulder.clone().addScaledVector(axis, distance));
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
    try {
        humanoid.autoUpdateHumanBones = true;
        for (const [mode, duration] of [['idle', 8], ['thinking', 6], ['wave', 3], ['walk', 1], ['run', 0.65], ['jump', 1], ['takeoff', 0.18], ['fall', 1.2], ['land', 0.22], ['fly', 4]]) {
            const times = [];
            const values = new Map(nodes.map(([name]) => [name, []]));
            const steps = Math.max(8, Math.ceil(duration * 24));
            for (let i = 0; i <= steps; i++) {
                const t = i / steps;
                const breath = Math.sin(t * Math.PI * 4);
                const sway = Math.sin(t * Math.PI * 2);
                const thinking = mode === 'thinking';
                const wave = mode === 'wave' ? Math.min(1, t / 0.18, (1 - t) / 0.18) : 0;
                // A quiet, asymmetric stance: arms hang near the torso rather
                // than an A-pose, elbows stay soft, and one knee is unlocked.
                // Keep the leg pose steady so breathing does not slide feet.
                humanoid.setNormalizedPose({
                    hips: { rotation: rotation(0, 0.025, 0.018) },
                    spine: { rotation: rotation(0.018 + 0.012 * breath, -0.015, -0.018 + 0.009 * sway) },
                    chest: { rotation: rotation(-0.018 - 0.014 * breath, 0.008 * sway, -0.006 * sway) },
                    neck: { rotation: rotation(thinking ? 0.045 + 0.015 * breath : 0, thinking ? -0.025 : 0, thinking ? -0.055 : 0) },
                    head: { rotation: rotation((thinking ? -0.035 : 0) + 0.018 * breath,
                        (thinking ? -0.055 : 0) + 0.045 * sway, thinking ? -0.045 + 0.012 * breath : 0.015 * sway) },
                    leftShoulder: { rotation: rotation(0, 0.015, -0.035) },
                    rightShoulder: { rotation: rotation(0, -0.02, 0.025) },
                    leftUpperArm: { rotation: rotation(0.025, -0.08, -1.34 + 0.015 * breath) },
                    rightUpperArm: { rotation: rotation(-0.015, 0.06, 1.30 - 2.13 * wave - 0.012 * breath) },
                    leftLowerArm: { rotation: rotation(0, -0.24, -0.12) },
                    rightLowerArm: { rotation: rotation(0, 0.20, 0.16 - 1.15 * wave + 0.32 * wave * Math.sin(t * Math.PI * 12)) },
                    leftHand: { rotation: rotation(0.04, 0.025, -0.06) },
                    rightHand: { rotation: rotation(thinking ? 0.22 : 0.035,
                        (thinking ? -0.18 : -0.02) + 0.3 * wave * Math.sin(t * Math.PI * 12), thinking ? 0.15 : 0.07) },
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
                if (thinking) poseThinkingArm(vrm, t * Math.PI * 2);
                humanoid.update();
                times.push(t * duration);
                for (const [name, node] of nodes) values.get(name).push(...node.quaternion.toArray());
            }
            const tracks = nodes.map(([name, node]) => new THREE.QuaternionKeyframeTrack(
                `${node.uuid}.quaternion`, times, values.get(name)
            ));
            const blink = vrm.expressionManager?.getExpressionTrackName('blink');
            // Short locomotion loops must close the second blink before
            // their final key, keeping expression times ordered and in range.
            const blinkDuration = Math.min(0.2, duration * 0.24);
            if (blink) tracks.push(new THREE.NumberKeyframeTrack(blink,
                [0, duration * 0.28, duration * 0.28 + blinkDuration * 0.4, duration * 0.28 + blinkDuration,
                    duration * 0.74, duration * 0.74 + blinkDuration * 0.4, duration * 0.74 + blinkDuration, duration],
                [0, 0, 1, 0, 0, 1, 0, 0]));
            const happy = vrm.expressionManager?.getExpressionTrackName('happy');
            if (happy) tracks.push(new THREE.NumberKeyframeTrack(happy,
                [0, duration / 2, duration], mode === 'wave' ? [0.08, 0.4, 0.08] : [0.06, 0.1, 0.06]));
            const lookUp = vrm.expressionManager?.getExpressionTrackName('lookUp');
            if (lookUp) tracks.push(new THREE.NumberKeyframeTrack(lookUp,
                [0, duration * 0.35, duration * 0.6, duration], mode === 'thinking' ? [0.06, 0.22, 0.12, 0.06] : [0, 0, 0, 0]));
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
