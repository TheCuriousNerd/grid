// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { BUILTIN_EMOTES, normalizeEmoteParameters } from '../../../../shared/avatar-emotes.js';

const smooth = value => { const t = THREE.MathUtils.clamp(value, 0, 1); return t * t * (3 - 2 * t); };
const rotation = (x = 0, y = 0, z = 0) => new THREE.Quaternion().setFromEuler(new THREE.Euler(x, y, z));

function crossedLeg(sign) {
    // Aim the thigh out and forwards, then fold the shin back across the
    // midline. Derive the hip's external rotation from that knee hinge plane;
    // independent Euler splay/twist leaves the knees pointing the wrong way.
    const thigh = new THREE.Vector3(sign * 0.58, 0.10, 0.81).normalize();
    const shin = new THREE.Vector3(-sign * 0.97, sign > 0 ? 0.02 : -0.06, -0.23).normalize();
    const knee = Math.acos(THREE.MathUtils.clamp(thigh.dot(shin), -1, 1));
    const y = thigh.clone().negate();
    const z = thigh.clone().multiplyScalar(Math.cos(knee)).sub(shin).normalize();
    const x = y.clone().cross(z).normalize();
    const upper = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, z));
    const lower = rotation(knee);
    const toes = new THREE.Vector3(-sign, 0.3, 0.15).normalize();
    const footWorld = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), toes);
    return { upper, lower, foot: upper.clone().multiply(lower).invert().multiply(footWorld) };
}
const CROSSED_LEGS = new Map([[1, crossedLeg(1)], [-1, crossedLeg(-1)]]);

// Canonical sitting poses; player/camera and collision root stay with movement.
export function postureEmoteClip(id, duration) {
    return { duration, sample(time, body = 'full', options = {}) {
        const seconds = THREE.MathUtils.clamp(time, 0, duration);
        const pose = normalizeEmoteParameters(id, options).sitPose;
        const amount = smooth(seconds / 1.2);
        const bones = [];
        const boneQ = (name, rest, target) => bones.push([name, rotation(...rest).slerp(target, amount).toArray()]);
        const bone = (name, rest, target) => boneQ(name, rest, rotation(...target));
        let hipDrop = -0.82, thigh = -1.35, knee = 2.25, splay = 0.65, torso = 0.08;
        if (pose === 'kneel') { hipDrop = -0.58; thigh = -1.42; knee = 2.85; splay = 0.04; torso = 0; }
        if (pose === 'squat') { hipDrop = -0.67; thigh = -2; knee = 2.65; splay = 0.18; torso = 0.32; }
        if (pose === 'legs-forward') { hipDrop = -0.85; thigh = -Math.PI / 2; knee = 0.04; splay = 0.06; torso = 0.05; }
        bone('hips', [0, 0, 0], [0, 0, 0]);
        bone('spine', [0, 0, 0], [torso, 0, 0]);
        bone('chest', [0, 0, 0], [0, 0, 0]);
        bone('neck', [0, 0, 0], [0, 0, 0]);
        bone('head', [0, 0, 0], [-torso * 0.5, 0, 0]);
        for (const [side, sign] of [['left', 1], ['right', -1]]) {
            bone(`${side}Shoulder`, [0, 0, 0], [0, 0, 0]);
            bone(`${side}UpperArm`, [0, 0, -1.3 * sign], [-0.35, 0, -1.2 * sign]);
            bone(`${side}LowerArm`, [0, 0, -0.08 * sign], [-0.65, 0, -0.12 * sign]);
            bone(`${side}Hand`, [0, 0, 0], [0, 0, 0]);
            if (pose === 'cross-legged') {
                const crossed = CROSSED_LEGS.get(sign);
                boneQ(`${side}UpperLeg`, [0, 0, 0], crossed.upper);
                boneQ(`${side}LowerLeg`, [0, 0, 0], crossed.lower);
                boneQ(`${side}Foot`, [0, 0, 0], crossed.foot);
            } else {
                bone(`${side}UpperLeg`, [0, 0, 0], [thigh, 0, splay * sign]);
                bone(`${side}LowerLeg`, [0, 0, 0], [knee, 0, 0]);
                bone(`${side}Foot`, [0, 0, 0], [pose === 'kneel' ? 0.9 : pose === 'legs-forward' ? 0.08 : -thigh - knee, 0, 0]);
            }
            bone(`${side}Toes`, [0, 0, 0], [0, 0, 0]);
        }
        return { bones, expressions: [], hips: body === 'full' ? [0, hipDrop * amount, 0] : null };
    } };
}

// Bake only pelvis clearance for this rig. Pose sampling never changes the live
// skeleton, and the small tables are scoped to the avatar lease. This accounts
// for different limb proportions without retaining a second simulated skeleton.
export function createVRMPostureEmote(vrm, id) {
    const entry = BUILTIN_EMOTES.find(item => item.id === id);
    if (!entry || id !== 'sit') return null;
    const clip = postureEmoteClip(id, entry.duration), tables = new Map(), steps = 96;
    const humanoid = vrm.humanoid, height = humanoid.normalizedRestPose.hips.position[1];
    if (!(height > 0)) return clip;
    const tableFor = options => {
        const key = id === 'sit' ? normalizeEmoteParameters(id, options).sitPose : id;
        if (tables.has(key)) return tables.get(key);
        const raw = humanoid.getRawPose(), normalized = humanoid.getNormalizedPose(), autoUpdate = humanoid.autoUpdateHumanBones;
        const table = new Float32Array(steps + 1);
        const point = node => vrm.scene.worldToLocal(node.getWorldPosition(new THREE.Vector3())).y;
        const contacts = [['hips', 0.10], ['head', 0.12], ...['left', 'right'].flatMap(side =>
            [[`${side}LowerLeg`, 0.055], [`${side}Foot`, 0.04], [`${side}Hand`, 0.03]])]
            .map(([name, radius]) => ({ node: humanoid.getRawBoneNode(name), radius: radius * height })).filter(item => item.node);
        try {
            humanoid.autoUpdateHumanBones = true;
            humanoid.resetNormalizedPose(); humanoid.update(); vrm.scene.updateWorldMatrix(true, true);
            const feet = ['leftFoot', 'rightFoot'].map(name => humanoid.getRawBoneNode(name)).filter(Boolean);
            const floor = feet.length ? Math.min(...feet.map(point)) - 0.04 * height : 0;
            for (let i = 0; i <= steps; i++) {
                const frame = clip.sample(i / steps * clip.duration, 'full', options);
                const pose = Object.fromEntries(frame.bones.map(([name, value]) => {
                    const q = [...value];
                    if (vrm.meta?.metaVersion === '0') { q[0] *= -1; q[2] *= -1; }
                    return [name, { rotation: q }];
                }));
                pose.hips.position = frame.hips.map(n => n * height);
                humanoid.resetNormalizedPose(); humanoid.setNormalizedPose(pose); humanoid.update();
                vrm.scene.updateWorldMatrix(true, true);
                const bottom = Math.min(...contacts.map(({ node, radius }) => point(node) - radius));
                table[i] = frame.hips[1] + (floor - bottom) / height;
            }
            tables.set(key, table); return table;
        } finally {
            humanoid.setNormalizedPose(normalized); humanoid.setRawPose(raw); humanoid.autoUpdateHumanBones = autoUpdate;
            vrm.scene.updateWorldMatrix(true, true);
        }
    };
    return { duration: clip.duration, sample(time, body = 'full', options = {}) {
        const frame = clip.sample(time, body, options);
        if (frame.hips) {
            const table = tableFor(options), t = THREE.MathUtils.clamp(time / clip.duration, 0, 1) * steps;
            const i = Math.floor(t);
            frame.hips[1] = THREE.MathUtils.lerp(table[i], table[Math.min(steps, i + 1)], t - i);
        }
        return frame;
    } };
}
