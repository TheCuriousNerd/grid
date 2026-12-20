// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { EMOTE_FILE_LIMIT } from '../../../../shared/avatar-emotes.js';
import { normalizeVMCFrame } from '../../../../shared/vmc.js';

/** Persist one library clip as a portable normalized VRMA, shared by the user
 * and AI avatars through the existing import/library path. No source meshes. */
export function exportMotionVRMA(motion, label) {
    const duration = motion.duration;
    if (!Number.isFinite(duration) || duration <= 0 || duration > 60) throw new Error('Choose an animation lasting up to 60 seconds.');
    const steps = Math.ceil(duration * 60 - 0.00001), times = [], rotations = new Map(), positions = [];
    for (let i = 0; i <= steps; i++) {
        const time = i === steps ? duration : i / 60, frame = motion.sample(time, 'full');
        if (!normalizeVMCFrame(frame) || frame.expressions.length) throw new Error('Expected a skeletal humanoid animation.');
        times.push(time);
        if (i === 0) for (const [name] of frame.bones) rotations.set(name, []);
        if (frame.bones.length !== rotations.size) throw new Error('Animation joints changed while sampling.');
        for (const [name, value] of frame.bones) {
            if (!rotations.has(name)) throw new Error('Animation joints changed while sampling.');
            rotations.get(name).push(...value);
        }
        const y = frame.hips?.[1] ?? 0;
        if (!Number.isFinite(y) || Math.abs(y) > 1) throw new Error('Invalid humanoid hip motion.');
        positions.push(0, 1 + y, 0);
    }
    const nodes = [{ name: 'hips', translation: [0, 1, 0] }], humanBones = { hips: { node: 0 } };
    for (const name of rotations.keys()) if (name !== 'hips') {
        humanBones[name] = { node: nodes.length }; nodes.push({ name });
    }
    const parents = { spine: 'hips', chest: 'spine', upperChest: 'chest', neck: 'upperChest', head: 'neck', jaw: 'head', leftEye: 'head', rightEye: 'head' };
    for (const side of ['left', 'right']) {
        for (const [child, parent] of [['Shoulder', 'upperChest'], ['UpperArm', side + 'Shoulder'], ['LowerArm', side + 'UpperArm'],
            ['Hand', side + 'LowerArm'], ['UpperLeg', 'hips'], ['LowerLeg', side + 'UpperLeg'], ['Foot', side + 'LowerLeg'], ['Toes', side + 'Foot']]) parents[side + child] = parent;
        for (const finger of ['Thumb', 'Index', 'Middle', 'Ring', 'Little']) {
            let parent = side + 'Hand';
            for (const joint of finger === 'Thumb' ? ['Metacarpal', 'Proximal', 'Distal'] : ['Proximal', 'Intermediate', 'Distal']) {
                parents[side + finger + joint] = parent; parent = side + finger + joint;
            }
        }
    }
    for (const [name, { node }] of Object.entries(humanBones)) if (name !== 'hips') {
        let parent = parents[name] || 'hips';
        while (!humanBones[parent]) parent = parents[parent] || 'hips';
        (nodes[humanBones[parent].node].children ||= []).push(node);
    }
    const arrays = [], accessors = [], bufferViews = [], samplers = [], channels = [];
    let byteLength = 0;
    const accessor = (values, type, width) => {
        const data = Float32Array.from(values), index = accessors.length;
        accessors.push({ bufferView: index, componentType: 5126, count: data.length / width, type });
        bufferViews.push({ buffer: 0, byteOffset: byteLength, byteLength: data.byteLength });
        byteLength += data.byteLength; arrays.push(new Uint8Array(data.buffer)); return index;
    };
    const input = accessor(times, 'SCALAR', 1);
    const track = (node, path, values, type, width) => {
        const sampler = samplers.length;
        samplers.push({ input, output: accessor(values, type, width), interpolation: 'LINEAR' });
        channels.push({ sampler, target: { node, path } });
    };
    for (const [name, values] of rotations) track(humanBones[name].node, 'rotation', values, 'VEC4', 4);
    track(0, 'translation', positions, 'VEC3', 3);
    const doc = { asset: { version: '2.0', generator: 'Grid animation import' }, extensionsUsed: ['VRMC_vrm_animation'],
        extensions: { VRMC_vrm_animation: { specVersion: '1.0', humanoid: { humanBones } } },
        scene: 0, scenes: [{ nodes: [0] }], nodes, buffers: [{ byteLength }], bufferViews, accessors,
        animations: [{ name: label, samplers, channels }] };
    const json = new TextEncoder().encode(JSON.stringify(doc)), padded = Math.ceil(json.length / 4) * 4;
    if (28 + padded + byteLength > EMOTE_FILE_LIMIT) throw new Error('The extracted animation exceeds 8 MiB.');
    const bytes = new Uint8Array(28 + padded + byteLength), view = new DataView(bytes.buffer);
    view.setUint32(0, 0x46546c67, true); view.setUint32(4, 2, true); view.setUint32(8, bytes.length, true);
    view.setUint32(12, padded, true); view.setUint32(16, 0x4e4f534a, true);
    bytes.fill(32, 20, 20 + padded); bytes.set(json, 20);
    view.setUint32(20 + padded, byteLength, true); view.setUint32(24 + padded, 0x004e4942, true);
    let cursor = 28 + padded; for (const data of arrays) { bytes.set(data, cursor); cursor += data.length; }
    return new File([bytes], `${label.replace(/[\u0000-\u001f/\\]/g, '_').slice(0, 64) || 'Animation'}.vrma`, { type: 'model/gltf-binary' });
}
