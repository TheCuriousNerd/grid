// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMAnimationLoaderPlugin } from '@pixiv/three-vrm-animation';
import { EMOTE_FILE_LIMIT, EMOTE_FORMATS, emoteFileFormat } from '../../../../shared/avatar-emotes.js';
import { avatarTrackingBoneGroup } from '../../../../shared/avatar-tracking.js';
import { normalizeVMCFrame } from '../../../../shared/vmc.js';

/** Validate before GLTFLoader can resolve a URI or allocate an accessor. */
export async function validateEmoteBlob(blob) {
    if (!blob || blob.size < 28 || blob.size > EMOTE_FILE_LIMIT) throw new Error('Choose a self-contained VRMA animation up to 8 MiB.');
    const bytes = await blob.arrayBuffer(), view = new DataView(bytes);
    if (view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2
        || view.getUint32(8, true) !== bytes.byteLength || view.getUint32(16, true) !== 0x4e4f534a) throw new Error('Expected a binary .vrma file.');
    const length = view.getUint32(12, true), bin = 20 + length;
    if (length > 512 * 1024 || bin + 8 > bytes.byteLength || view.getUint32(bin + 4, true) !== 0x004e4942
        || bin + 8 + view.getUint32(bin, true) !== bytes.byteLength) throw new Error('Invalid embedded VRMA buffer.');
    const doc = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, length)));
    if (doc.extensions?.VRMC_vrm_animation?.specVersion !== '1.0') throw new Error('Expected VRM Animation 1.0.');
    const inspect = (value, depth = 0) => {
        if (!value || typeof value !== 'object') return;
        if (depth > 64 || Object.hasOwn(value, 'uri')) throw new Error('VRMA must be self-contained.');
        if (value.extensions && Object.keys(value.extensions).some(name => name !== 'VRMC_vrm_animation')) throw new Error('Unsupported VRMA extension.');
        for (const child of Object.values(value)) inspect(child, depth + 1);
    };
    inspect(doc);
    if (['meshes', 'skins', 'images', 'textures', 'materials', 'cameras'].some(key => doc[key]?.length)
        || (doc.extensionsUsed || []).some(key => key !== 'VRMC_vrm_animation')
        || doc.buffers?.length !== 1 || !Number.isSafeInteger(doc.buffers[0].byteLength)
        || doc.buffers[0].byteLength < 0 || doc.buffers[0].byteLength > view.getUint32(bin, true)
        || doc.animations?.length !== 1) throw new Error('Choose one animation without models, images or external resources.');
    for (const [key, limit] of [['nodes', 256], ['accessors', 512], ['bufferViews', 512]]) {
        if (!Array.isArray(doc[key]) || doc[key].length > limit) throw new Error(`VRMA exceeds the ${key} budget.`);
    }
    const parents = new Set();
    const walk = (id, ancestors = new Set()) => {
        if (!Number.isInteger(id) || !doc.nodes[id] || ancestors.has(id) || ancestors.size > 64) throw new Error('Invalid VRMA hierarchy.');
        const next = new Set(ancestors); next.add(id);
        for (const child of doc.nodes[id].children || []) walk(child, next);
    };
    for (let id = 0; id < doc.nodes.length; id++) {
        for (const child of doc.nodes[id].children || []) {
            if (parents.has(child)) throw new Error('VRMA node has multiple parents.');
            parents.add(child);
        }
        walk(id);
    }
    for (const item of doc.bufferViews) {
        if (item.buffer !== 0 || !Number.isSafeInteger(item.byteLength) || item.byteLength < 0
            || !Number.isSafeInteger(item.byteOffset || 0) || (item.byteOffset || 0) < 0
            || (item.byteOffset || 0) + item.byteLength > doc.buffers[0].byteLength) throw new Error('Invalid VRMA buffer view.');
    }
    let elements = 0;
    for (const item of doc.accessors) {
        const components = { SCALAR: 1, VEC3: 3, VEC4: 4 }[item.type], buffer = doc.bufferViews[item.bufferView];
        if (!components || item.componentType !== 5126 || item.sparse || !buffer
            || !Number.isSafeInteger(item.count) || item.count < 1 || item.count > 14401
            || !Number.isSafeInteger(item.byteOffset || 0) || (item.byteOffset || 0) < 0
            || (item.byteOffset || 0) + item.count * components * 4 > buffer.byteLength
            || buffer.byteStride) throw new Error('Unsupported VRMA accessor.');
        elements += item.count * components;
    }
    if (elements > 1500000 || doc.animations[0].channels?.length > 128 || doc.animations[0].samplers?.length > 128) throw new Error('VRMA exceeds the animation budget.');
    // three-vrm-animation 3.5 does not retarget cubic spline tangents correctly.
    if (doc.animations[0].samplers?.some(s => s.interpolation && !['LINEAR', 'STEP'].includes(s.interpolation))) throw new Error('Use LINEAR or STEP interpolation when exporting VRMA.');
    return bytes;
}

export async function loadEmoteClip(blob, { format = emoteFileFormat(blob?.name) || 'vrma' } = {}) {
    if (!EMOTE_FORMATS.includes(format)) throw new Error('Choose a VRMA, FBX or BVH animation.');
    if (!blob || blob.size < 28) throw new Error('The animation file is empty or incomplete.');
    if (blob.size > EMOTE_FILE_LIMIT) throw new Error(`This ${format.toUpperCase()} is ${(blob.size / 1024 / 1024).toFixed(1)} MiB; the limit is 8 MiB. Use Import animations to extract a take from an FBX/GLB library, or export a smaller animation.`);
    if (format !== 'vrma') {
        const { loadHumanoidMotion } = await import('./AvatarHumanoidMotion.js');
        return loadHumanoidMotion(await blob.arrayBuffer(), format);
    }
    const bytes = await validateEmoteBlob(blob);
    const loader = new GLTFLoader();
    loader.register(parser => new VRMAnimationLoaderPlugin(parser));
    const gltf = await loader.parseAsync(bytes, '');
    const animation = gltf.userData.vrmAnimations?.[0];
    if (!animation || !Number.isFinite(animation.duration) || animation.duration <= 0 || animation.duration > 60
        || !Number.isFinite(animation.restHipsPosition.y) || animation.restHipsPosition.y < 0.001) throw new Error('VRMA must contain a 0–60 second humanoid animation.');
    const tracks = [...animation.humanoidTracks.rotation.values(), ...animation.humanoidTracks.translation.values(),
        ...animation.expressionTracks.preset.values(), ...animation.expressionTracks.custom.values()];
    if (!tracks.length) throw new Error('VRMA has no supported bone or expression tracks.');
    for (const track of tracks) {
        if (!track.validate() || [...track.values].some(n => !Number.isFinite(n) || Math.abs(n) > 10000)
            || [...track.times].some(n => !Number.isFinite(n) || n < 0 || n > 60)) throw new Error('VRMA contains invalid keyframes.');
    }
    const rotations = [...animation.humanoidTracks.rotation].map(([name, track]) => [name, track.createInterpolant()]);
    const expressions = [...animation.expressionTracks.preset, ...animation.expressionTracks.custom].map(([name, track]) => [name, track.createInterpolant()]);
    const hips = animation.humanoidTracks.translation.get('hips')?.createInterpolant();
    return {
        duration: animation.duration,
        sample(time, body = 'upper') {
            const bones = rotations.filter(([name]) => body === 'full' || !['hips', 'legs'].includes(avatarTrackingBoneGroup(name)))
                .map(([name, track]) => [name, new THREE.Quaternion().fromArray(track.evaluate(time)).normalize().toArray()]);
            const face = expressions.map(([name, track]) => [name, THREE.MathUtils.clamp(track.evaluate(time)[0], 0, 1)]);
            const frame = normalizeVMCFrame({ bones, expressions: face });
            if (!frame) throw new Error('VRMA contains unsupported humanoid or expression names.');
            // In-place playback: only vertical hips travel, relative to the
            // authored rest height. World movement stays with the controller.
            const y = body === 'full' && hips ? THREE.MathUtils.clamp(hips.evaluate(time)[1] / animation.restHipsPosition.y - 1, -1, 1) : null;
            return { ...frame, hips: y === null ? null : [0, y, 0] };
        }
    };
}

export { builtinEmoteClip } from '../assets/VRMEmoteClips.js';
