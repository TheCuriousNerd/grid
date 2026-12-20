// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { avatarTrackingBoneGroup } from '../../../../shared/avatar-tracking.js';
import { VMC_BONES } from '../../../../shared/vmc.js';
import { validateFBX } from './AvatarFBXValidation.js';

const canonical = [...VMC_BONES].filter(n => !/ThumbIntermediate$/.test(n)).concat('leftThumbMetacarpal', 'rightThumbMetacarpal');
const aliases = new Map(canonical.map(n => [n.toLowerCase(), n]));
const alias = (target, ...names) => names.forEach(name => aliases.set(name.toLowerCase(), target));
alias('hips', 'Hips', 'Hip', 'Pelvis', 'J_Bip_C_Hips');
alias('spine', 'Spine', 'LowerBack', 'Abdomen', 'J_Bip_C_Spine');
alias('chest', 'Spine1', 'Spine01', 'Chest', 'UpperBack', 'J_Bip_C_Chest');
alias('upperChest', 'Spine2', 'Spine02', 'UpperChest', 'Chest2', 'Thorax', 'J_Bip_C_UpperChest');
alias('neck', 'Neck1', 'LowerNeck', 'J_Bip_C_Neck'); alias('head', 'J_Bip_C_Head');
for (const [side, short] of [['left', 'L'], ['right', 'R']]) {
    for (const [target, names] of [
        ['Shoulder', ['Shoulder', 'Collar']], ['UpperArm', ['Arm', 'UpperArm', 'Shldr']],
        ['LowerArm', ['ForeArm', 'LowerArm', 'Elbow']], ['Hand', ['Hand', 'Wrist']],
        ['UpperLeg', ['UpLeg', 'Thigh', 'UpperLeg', 'Hip']], ['LowerLeg', ['Leg', 'Shin', 'Calf', 'LowerLeg', 'Knee']],
        ['Foot', ['Foot', 'Ankle']], ['Toes', ['ToeBase', 'Toe', 'Toes']]
    ]) {
        alias(side + target, ...names.flatMap(name => [side + name, short + name]), `J_Bip_${short}_${target}`);
    }
    for (const [finger, source] of [['Thumb', 'Thumb'], ['Index', 'Index'], ['Middle', 'Middle'], ['Ring', 'Ring'], ['Little', 'Pinky']]) {
        const joints = finger === 'Thumb' ? ['Metacarpal', 'Proximal', 'Distal'] : ['Proximal', 'Intermediate', 'Distal'];
        joints.forEach((joint, i) => alias(side + finger + joint, `${side}Hand${source}${i + 1}`,
            `${short}${source}${i + 1}`, `J_Bip_${short}_${finger}${i + 1}`));
        if (finger === 'Middle') joints.forEach((joint, i) => alias(side + finger + joint, `${short}Mid${i + 1}`));
    }
}
// Strip namespaces, separators and Mixamo's sanitized namespace prefix only.
const normalizedAliases = new Map([...aliases].map(([key, value]) => [key.replace(/[^a-z0-9]/g, ''), value]));
const boneKey = name => String(name).split(/[:|]/).at(-1).replace(/^mixamorig\d*/i, '').replace(/[^a-z0-9]/gi, '').toLowerCase();
export function humanoidMotionBone(name) {
    const unreal = String(name).split(/[:|]/).at(-1).toLowerCase();
    const spine = /^spine_0([123])$/.exec(unreal);
    if (spine) return ['spine', 'chest', 'upperChest'][Number(spine[1]) - 1];
    if (unreal === 'neck_01') return 'neck';
    const limb = /^(clavicle|upperarm|lowerarm|hand|thigh|calf|foot|ball)_([lr])$/.exec(unreal);
    if (limb) return (limb[2] === 'l' ? 'left' : 'right') + ({ clavicle: 'Shoulder', upperarm: 'UpperArm', lowerarm: 'LowerArm',
        hand: 'Hand', thigh: 'UpperLeg', calf: 'LowerLeg', foot: 'Foot', ball: 'Toes' })[limb[1]];
    const finger = /^(thumb|index|middle|ring|pinky)_0([123])_([lr])$/.exec(unreal);
    if (finger) return (finger[3] === 'l' ? 'left' : 'right') + ({ thumb: 'Thumb', index: 'Index', middle: 'Middle', ring: 'Ring', pinky: 'Little' })[finger[1]]
        + (finger[1] === 'thumb' ? ['Metacarpal', 'Proximal', 'Distal'] : ['Proximal', 'Intermediate', 'Distal'])[Number(finger[2]) - 1];
    return normalizedAliases.get(boneKey(name)) || null;
}

/** Parse the small BVH grammar with explicit bounds; no file/resource resolver. */
export function parseBVHMotion(text) {
    const tokens = text.trim().split(/\s+/), records = [];
    let index = 0, channels = 0;
    const take = expected => {
        const token = tokens[index++];
        if (token === undefined || (expected && token !== expected)) throw new Error(`Invalid BVH: expected ${expected || 'a value'}.`);
        return token;
    };
    const number = (limit = 10000) => {
        const value = Number(take());
        if (!Number.isFinite(value) || Math.abs(value) > limit) throw new Error('BVH contains invalid motion values.');
        return value;
    };
    const readJoint = (parent, kind, depth = 0) => {
        if (depth > 64 || records.length >= 256) throw new Error('BVH exceeds the skeleton budget.');
        const bone = new THREE.Bone();
        bone.name = kind === 'End' ? (take('Site'), `EndSite${records.length}`) : take();
        if (bone.name.length > 128) throw new Error('BVH joint name is too long.');
        parent?.add(bone);
        take('{'); take('OFFSET'); bone.position.set(number(), number(), number());
        const record = { bone, channels: [], start: channels };
        records.push(record);
        if (kind !== 'End') {
            take('CHANNELS'); const count = number();
            if (!Number.isInteger(count) || count < 3 || count > 6) throw new Error('BVH joints need 3–6 motion channels.');
            record.channels = Array.from({ length: count }, () => take()); channels += count;
            if (new Set(record.channels).size !== count || record.channels.some(c => !/^[XYZ](position|rotation)$/.test(c))
                || ['Xrotation', 'Yrotation', 'Zrotation'].some(c => !record.channels.includes(c))) throw new Error('Unsupported BVH motion channels.');
        }
        while (tokens[index] !== '}') {
            const child = take();
            if (kind === 'End' || !['JOINT', 'End'].includes(child)) throw new Error('Invalid BVH joint hierarchy.');
            readJoint(bone, child, depth + 1);
        }
        take('}'); return bone;
    };
    take('HIERARCHY'); take('ROOT'); const root = readJoint(null, 'ROOT');
    take('MOTION'); take('Frames:'); const frames = number(14401); take('Frame'); take('Time:'); const step = number();
    if (!Number.isInteger(frames) || frames < 2 || frames > 14401 || step <= 0 || (frames - 1) * step > 60
        || frames * channels > 1_500_000 || tokens.length - index !== frames * channels) throw new Error('BVH must contain one complete animation up to 60 seconds.');
    const times = Float32Array.from({ length: frames }, (_, i) => i * step);
    for (const record of records) if (record.channels.length) {
        record.rotations = new Float32Array(frames * 4);
        if (record.channels.some(c => c.endsWith('position'))) record.positions = new Float32Array(frames * 3);
    }
    const rotation = new THREE.Quaternion(), axisRotation = new THREE.Quaternion();
    const axes = { X: new THREE.Vector3(1, 0, 0), Y: new THREE.Vector3(0, 1, 0), Z: new THREE.Vector3(0, 0, 1) };
    for (let frame = 0; frame < frames; frame++) for (const record of records) {
        if (!record.channels.length) continue;
        rotation.identity(); const position = record.bone.position.clone();
        for (const channel of record.channels) {
            const value = number(), axis = channel[0];
            if (channel.endsWith('rotation')) rotation.multiply(axisRotation.setFromAxisAngle(axes[axis], THREE.MathUtils.degToRad(value)));
            else position[axis.toLowerCase()] += value;
        }
        rotation.toArray(record.rotations, frame * 4);
        if (record.positions) position.toArray(record.positions, frame * 3);
    }
    const tracks = records.flatMap(record => record.rotations ? [
        new THREE.QuaternionKeyframeTrack(`${record.bone.uuid}.quaternion`, times, record.rotations),
        ...(record.positions ? [new THREE.VectorKeyframeTrack(`${record.bone.uuid}.position`, times, record.positions)] : [])
    ] : []);
    // BVH commonly puts ROOT's reference offset at zero and stores absolute
    // hip height in its position channels. Reconstruct a standing reference
    // from the leg offsets, without subtracting a possibly crouched first frame.
    if (humanoidMotionBone(root.name) === 'hips' && Math.abs(root.position.y) < 0.001) {
        root.updateMatrixWorld(true);
        const feet = records.filter(({ bone }) => ['leftFoot', 'rightFoot'].includes(humanoidMotionBone(bone.name)))
            .map(({ bone }) => bone.getWorldPosition(new THREE.Vector3()).y);
        if (feet.length) root.position.y = -Math.min(...feet);
    }
    return { root, clip: new THREE.AnimationClip('BVH', -1, tracks) };
}

/** Convert skeleton-local motion to the canonical, avatar-independent pose stream. */
export function retargetHumanoidMotion(root, clip) {
    root.updateMatrixWorld(true);
    const records = [], byNode = new Map(), byName = new Map(), mapped = new Map();
    const sourceNames = new Set(); root.traverse(node => sourceNames.add(boneKey(node.name)));
    root.traverse(node => {
        // Up to 256 source nodes plus the loader scene and axis-conversion root.
        if (records.length >= 258) throw new Error('Animation exceeds the skeleton budget.');
        const parent = byNode.get(node.parent);
        let name = humanoidMotionBone(node.name);
        // Some BVH exporters call the upper arm Shoulder and the clavicle
        // Collar; Unity/Mixamo instead use Shoulder for the clavicle.
        for (const side of ['left', 'right', 'l', 'r']) if (boneKey(node.name) === side + 'shoulder'
            && sourceNames.has(side + 'collar') && !sourceNames.has(side + 'arm') && !sourceNames.has(side + 'upperarm')) {
            name = (side.startsWith('l') ? 'left' : 'right') + 'UpperArm';
        }
        if (name && mapped.has(name)) throw new Error(`Multiple source joints map to ${name}. Export a single humanoid skeleton.`);
        const worldRest = node.getWorldQuaternion(new THREE.Quaternion());
        const position = node.getWorldPosition(new THREE.Vector3());
        if ([...worldRest.toArray(), ...position.toArray(), ...node.scale.toArray()].some(n => !Number.isFinite(n))) throw new Error('Invalid skeleton rest pose.');
        if (node.scale.toArray().some(n => n <= 0) || Math.max(...node.scale.toArray()) - Math.min(...node.scale.toArray()) > 0.0001) throw new Error('Export the skeleton with uniform, positive scale.');
        let mappedParent = parent;
        while (mappedParent && !mappedParent.name) mappedParent = mappedParent.parent;
        const record = { node, parent, name, mappedParent, worldRestInverse: worldRest.invert(), restPosition: position,
            localRest: node.quaternion.clone(), world: new THREE.Quaternion(), delta: new THREE.Quaternion(), animated: false };
        records.push(record); byNode.set(node, record); byName.set(node.uuid, record);
        if (node.name) {
            if (byName.has(node.name)) throw new Error('Animation joint names must be unique.');
            byName.set(node.name, record);
        }
        if (name) mapped.set(name, record);
    });
    const hips = mapped.get('hips');
    if (!hips || ![...mapped.keys()].some(n => ['head', 'spine', 'chest'].includes(n))) throw new Error('No supported humanoid rig found. Use Mixamo, VRM/Unity humanoid or standard BVH joint names.');
    const feet = ['leftFoot', 'rightFoot'].map(n => mapped.get(n)?.restPosition.y).filter(Number.isFinite);
    const height = feet.length ? hips.restPosition.y - Math.min(...feet) : hips.restPosition.y;
    const head = mapped.get('head') || mapped.get('chest') || mapped.get('spine');
    if (height < 0.001 || head.restPosition.y <= hips.restPosition.y) throw new Error('Use an upright Y-up humanoid skeleton in its reference pose.');
    if (!clip?.tracks?.length || clip.tracks.length > 768) throw new Error('No supported skeletal animation was found.');
    let start = Infinity, end = -Infinity, elements = 0;
    for (const track of clip.tracks) {
        if (!track.times.length || track.times.length > 14401 || (elements += track.values.length) > 1_500_000
            || !track.validate() || [...track.values].some(n => !Number.isFinite(n) || Math.abs(n) > 10000)
            || [...track.times].some((n, i) => !Number.isFinite(n) || (i > 0 && n <= track.times[i - 1]))) throw new Error('Animation contains invalid or excessive keyframes.');
        const binding = THREE.PropertyBinding.parseTrackName(track.name), record = byName.get(binding.nodeName);
        if (!record) continue;
        if (binding.propertyName === 'quaternion') {
            if (track.getValueSize() !== 4) throw new Error('Export baked XYZ rotation channels for every animated FBX joint.');
            for (let i = 0; i < track.values.length; i += 4) if (Math.hypot(...track.values.slice(i, i + 4)) < 0.001) throw new Error('Invalid rotation quaternion.');
            record.rotation = track.createInterpolant();
        } else if (binding.propertyName === 'position' && (record === hips || isAncestor(record, hips))) {
            if (track.getValueSize() !== 3) throw new Error('Invalid hip position keyframes.');
            record.position = track.createInterpolant();
        } else continue;
        start = Math.min(start, track.times[0]); end = Math.max(end, track.times.at(-1));
    }
    for (const record of records) record.animated = !!record.rotation || (!record.parent?.name && record.parent?.animated) || false;
    const rotations = records.filter(record => record.name && record.animated);
    if (!rotations.length || !Number.isFinite(end - start) || end <= start || end - start > 60) throw new Error('Choose a humanoid animation lasting up to 60 seconds.');
    const q = new THREE.Quaternion(), point = new THREE.Vector3(), matrix = new THREE.Matrix4();
    return {
        duration: end - start,
        sample(time, body = 'upper') {
            const at = start + THREE.MathUtils.clamp(time, 0, end - start);
            for (const record of records) {
                record.world.copy(record.rotation ? q.fromArray(record.rotation.evaluate(at)).normalize() : record.localRest);
                if (record.parent) record.world.premultiply(record.parent.world);
                record.delta.copy(record.world).multiply(record.worldRestInverse).normalize();
            }
            const bones = rotations.filter(({ name }) => body === 'full' || !['hips', 'legs'].includes(avatarTrackingBoneGroup(name))).map(record => {
                q.copy(record.delta);
                if (record.mappedParent) q.premultiply(record.mappedParent.delta.clone().invert());
                return [record.name, q.normalize().toArray()];
            });
            let hipOffset = null;
            if (body === 'full') {
                // Only the hips/root translation chain matters. Horizontal
                // travel never moves the player or bypasses locomotion.
                point.set(0, 0, 0);
                for (let record = hips; record; record = record.parent) {
                    matrix.compose(record.position ? new THREE.Vector3().fromArray(record.position.evaluate(at)) : record.node.position,
                        record.rotation ? q.fromArray(record.rotation.evaluate(at)).normalize() : record.localRest, record.node.scale);
                    point.applyMatrix4(matrix);
                }
                hipOffset = [0, THREE.MathUtils.clamp((point.y - hips.restPosition.y) / height, -1, 1), 0];
            }
            return { bones, expressions: [], hips: hipOffset };
        }
    };
}

function isAncestor(candidate, record) {
    for (let parent = record.parent; parent; parent = parent.parent) if (parent === candidate) return true;
    return false;
}

export async function loadHumanoidMotion(bytes, format) {
    if (format === 'bvh') {
        const { root, clip } = parseBVHMotion(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        return retargetHumanoidMotion(root, clip);
    }
    const checked = await validateFBX(bytes);
    // Defense in depth: even an unsupported resource must not fetch a URL.
    const manager = new THREE.LoadingManager();
    manager.setURLModifier(() => { throw new Error('Animation imports cannot load external resources.'); });
    const root = new FBXLoader(manager).parse(checked, '');
    // Mixamo exports can include an unused default take alongside the motion.
    const clips = (root.animations || []).filter(clip => clip.tracks.length && clip.duration > 0);
    if (clips.length !== 1) throw new Error('Export one animated take per FBX file (empty default takes are allowed).');
    return retargetHumanoidMotion(root, clips[0]);
}
