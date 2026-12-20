// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { EMOTE_FILE_LIMIT } from '../../../../shared/avatar-emotes.js';
import { retargetHumanoidMotion } from './AvatarHumanoidMotion.js';

/** Read only transforms and animation accessors. Meshes, textures, skins and
 * materials are never passed to a model loader or fetched/allocated. */
export async function readGLBAnimationLibrary(file) {
    if (!file || file.size < 28 || file.size > EMOTE_FILE_LIMIT) throw new Error('Choose a self-contained GLB animation library up to 8 MiB.');
    const bytes = await file.arrayBuffer(), view = new DataView(bytes);
    if (view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2
        || view.getUint32(8, true) !== bytes.byteLength || view.getUint32(16, true) !== 0x4e4f534a) throw new Error('Expected a binary glTF 2.0 (.glb) animation library.');
    const jsonSize = view.getUint32(12, true), bin = 20 + jsonSize;
    if (jsonSize > 4 * 1024 * 1024 || bin + 8 > bytes.byteLength || view.getUint32(bin + 4, true) !== 0x004e4942
        || bin + 8 + view.getUint32(bin, true) !== bytes.byteLength) throw new Error('GLB animations need one embedded binary buffer.');
    const doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes, 20, jsonSize)));
    if (doc.asset?.version !== '2.0' || doc.buffers?.length !== 1 || doc.buffers[0].uri
        || !Number.isSafeInteger(doc.buffers[0].byteLength) || doc.buffers[0].byteLength < 0
        || doc.buffers[0].byteLength > view.getUint32(bin, true)) throw new Error('GLB animation buffers must be embedded.');
    for (const [key, limit] of [['nodes', 256], ['animations', 64], ['accessors', 16384], ['bufferViews', 16384]]) {
        if (!Array.isArray(doc[key]) || !doc[key].length || doc[key].length > limit) throw new Error(`GLB exceeds the ${key} budget.`);
    }
    const parents = new Map(), roots = [], nodes = doc.nodes.map((item, i) => {
        if (!item || item.matrix || item.extensions) throw new Error('Export GLB joints with ordinary translation, rotation and scale.');
        const node = new THREE.Bone(); node.name = typeof item.name === 'string' ? item.name : `joint${i}`;
        if (node.name.length > 128) throw new Error('GLB joint name is too long.');
        for (const [key, width, target] of [['translation', 3, node.position], ['rotation', 4, node.quaternion], ['scale', 3, node.scale]]) {
            if (item[key] === undefined) continue;
            if (!Array.isArray(item[key]) || item[key].length !== width || item[key].some(n => !Number.isFinite(n) || Math.abs(n) > 10000)) throw new Error('Invalid GLB joint transform.');
            target.fromArray(item[key]);
        }
        if (node.quaternion.length() < 0.001) throw new Error('Invalid GLB joint rotation.');
        node.quaternion.normalize();
        if (item.children !== undefined && (!Array.isArray(item.children) || item.children.length > 256)) throw new Error('Invalid GLB skeleton hierarchy.');
        for (const child of item.children || []) {
            if (!Number.isInteger(child) || child < 0 || child >= doc.nodes.length || parents.has(child)) throw new Error('Invalid GLB skeleton parent.');
            parents.set(child, i);
        }
        return node;
    });
    for (let id = 0; id < nodes.length; id++) {
        const seen = new Set();
        for (let next = id; next !== undefined; next = parents.get(next)) {
            if (seen.has(next) || seen.size > 64) throw new Error('Invalid GLB skeleton hierarchy.');
            seen.add(next);
        }
        if (parents.has(id)) nodes[parents.get(id)].add(nodes[id]); else roots.push(nodes[id]);
    }
    const root = new THREE.Group(); root.add(...roots);
    const choices = doc.animations.map((animation, index) => {
        if (!animation || !Array.isArray(animation.channels) || !animation.channels.length || animation.channels.length > 768
            || !Array.isArray(animation.samplers) || animation.samplers.length > 768) throw new Error('GLB animation exceeds the track budget.');
        return { index, label: (typeof animation.name === 'string' ? animation.name.trim() : '').slice(0, 64) || `Animation ${index + 1}` };
    });
    return { choices, load(index) {
        if (!Number.isInteger(index) || !choices[index]) throw new Error('Choose an animation from the GLB library.');
        const animation = doc.animations[index], tracks = [], bindings = new Set();
        let elements = 0;
        const read = (id, width) => {
            const a = Number.isInteger(id) ? doc.accessors[id] : null;
            const b = a && Number.isInteger(a.bufferView) ? doc.bufferViews[a.bufferView] : null;
            if (!a || !b || a.componentType !== 5126 || a.type !== ({ 1: 'SCALAR', 3: 'VEC3', 4: 'VEC4' })[width]
                || a.sparse || a.extensions || a.normalized || b.buffer !== 0 || b.extensions
                || (b.byteStride !== undefined && b.byteStride !== width * 4)
                || !Number.isInteger(a.count) || a.count < 1 || a.count > 14401 || (elements += a.count * width) > 1_500_000) throw new Error('Unsupported or oversized GLB animation accessor.');
            const offset = a.byteOffset ?? 0, start = b.byteOffset ?? 0;
            if (![offset, start, b.byteLength].every(n => Number.isSafeInteger(n) && n >= 0)
                || offset + a.count * width * 4 > b.byteLength || start + b.byteLength > doc.buffers[0].byteLength) throw new Error('Invalid GLB animation buffer bounds.');
            const result = new Float32Array(a.count * width);
            for (let i = 0; i < result.length; i++) {
                const n = view.getFloat32(bin + 8 + start + offset + i * 4, true);
                if (!Number.isFinite(n) || Math.abs(n) > 10000) throw new Error('Invalid GLB animation value.');
                result[i] = n;
            }
            return result;
        };
        for (const channel of animation.channels) {
            const target = channel?.target, sampler = Number.isInteger(channel?.sampler) ? animation.samplers[channel.sampler] : null;
            if (!sampler || !Number.isInteger(target?.node) || !nodes[target.node] || target.extensions
                || !['rotation', 'translation', 'scale'].includes(target.path)) throw new Error('GLB emotes support skeletal body animation only.');
            if (!['LINEAR', 'STEP'].includes(sampler.interpolation || 'LINEAR')) throw new Error('Export GLB motion with baked linear or step keyframes.');
            const key = `${target.node}:${target.path}`;
            if (bindings.has(key)) throw new Error('GLB animation has duplicate joint tracks.');
            bindings.add(key);
            const times = read(sampler.input, 1), width = target.path === 'rotation' ? 4 : 3, values = read(sampler.output, width);
            if (values.length !== times.length * width) throw new Error('GLB animation keyframe counts do not match.');
            if (times[0] < 0 || times.some((n, i) => i > 0 && n <= times[i - 1])) throw new Error('GLB animation times must increase.');
            if (target.path === 'scale') {
                const rest = nodes[target.node].scale.toArray();
                if (values.some((n, i) => Math.abs(n - rest[i % 3]) > 0.0001)) throw new Error('Animated joint scaling is not supported. Export rotation and position motion.');
                continue;
            }
            const Track = target.path === 'rotation' ? THREE.QuaternionKeyframeTrack : THREE.VectorKeyframeTrack;
            tracks.push(new Track(`${nodes[target.node].uuid}.${target.path === 'rotation' ? 'quaternion' : 'position'}`, times, values,
                sampler.interpolation === 'STEP' ? THREE.InterpolateDiscrete : THREE.InterpolateLinear));
        }
        return retargetHumanoidMotion(root, new THREE.AnimationClip(choices[index].label, -1, tracks));
    } };
}
