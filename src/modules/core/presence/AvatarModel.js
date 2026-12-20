// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { normalizeAvatarLimits, readAvatarLimits } from '../../../../shared/avatar-limits.js';
import * as THREE from 'three';
import { getAvatarModelHeight, normalizeAvatarModel } from '../../../../shared/avatar-model.js';
import { getModelAssetHumanoidBones, getModelAssetExpressionManager, getModelAssetVMCMapper, getModelAssetEyePosition, hasModelAssetRuntime, updateModelAssetRuntime } from '../assets/ModelAssetLoader.js';
import { isModelPoseManaged } from '../assets/ModelAttachmentTargets.js';
import { AvatarTracking } from './AvatarTracking.js';
import { AvatarXRTracking } from './AvatarXRTracking.js';
import { AvatarAnimationController } from './AvatarAnimationController.js';
import { VRM_AVATAR_CLIPS } from '../assets/VRMAvatarAnimations.js';
import { AvatarFootPlanting, createAvatarFootGroundSampler } from './AvatarFootPlanting.js';
import { createAvatarRagdollEnvironment } from './AvatarRagdollEnvironment.js';
import { createModelAssetEmoteLayer, getModelAssetBuiltinEmoteClip, setModelAssetPhysics, getModelAssetPhysics, resetModelAssetPhysics } from '../assets/ModelAssetLoader.js';

// Player avatars are deliberately narrower than arbitrary world models. A
// self-contained, uncompressed GLB prevents external requests and bounds the
// expensive decode work before the loader creates CPU/GPU resources.
export async function validateAvatarBlob(blob, limits = null) {
    limits = normalizeAvatarLimits(limits);
    if (!blob || blob.size < 20) throw new Error('Expected a binary VRM file');
    if (blob.size > limits.bytes) throw new Error(`VRM exceeds your ${limits.bytes / (1024 * 1024)} MiB avatar limit`);
    const bytes = await blob.arrayBuffer();
    const view = new DataView(bytes);
    if (view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2
        || view.getUint32(8, true) !== bytes.byteLength) throw new Error('Expected a binary VRM file');
    const jsonLength = view.getUint32(12, true);
    if (view.getUint32(16, true) !== 0x4e4f534a || jsonLength > 2 * 1024 * 1024 * Math.max(1, limits.rigScale)
        || 20 + jsonLength + 8 > bytes.byteLength) throw new Error('Invalid VRM manifest');
    const doc = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, jsonLength)));
    const binStart = 20 + jsonLength;
    if (view.getUint32(binStart + 4, true) !== 0x004e4942
        || binStart + 8 + view.getUint32(binStart, true) !== bytes.byteLength) throw new Error('Expected one embedded binary buffer');
    const binLength = view.getUint32(binStart, true);
    if (!doc.extensions?.VRM && !doc.extensions?.VRMC_vrm) throw new Error('File has no VRM 0.x or 1.0 humanoid');
    const allowed = new Set(['VRM', 'VRMC_vrm', 'VRMC_materials_mtoon', 'VRMC_springBone',
        'VRMC_node_constraint', 'VRMC_materials_hdr_emissiveMultiplier', 'KHR_materials_unlit',
        'KHR_texture_transform', 'KHR_materials_emissive_strength']);
    if ((doc.extensionsUsed || []).some(name => !allowed.has(name))) throw new Error('Unsupported compressed or extended avatar');
    if (!Array.isArray(doc.buffers) || doc.buffers.length !== 1 || doc.buffers[0].uri
        || doc.buffers[0].byteLength > binLength) throw new Error('Avatar buffers must be embedded');
    for (const [key, cap] of [['nodes', 512], ['meshes', 128], ['materials', 64], ['textures', 64], ['images', 64], ['accessors', 2048], ['bufferViews', 2048], ['animations', 16]]) {
        if (doc[key] && (!Array.isArray(doc[key]) || doc[key].length > cap * limits.rigScale)) throw new Error(`Avatar exceeds ${key} budget`);
    }
    let primitives = 0, targets = 0;
    const inspect = value => {
        if (!value || typeof value !== 'object') return;
        if (Object.hasOwn(value, 'uri')) throw new Error('External avatar resources are forbidden');
        if (value.extensions && Object.keys(value.extensions).some(name => !allowed.has(name))) throw new Error('Unsupported avatar extension');
        for (const child of Object.values(value)) inspect(child);
    };
    inspect(doc);
    for (const mesh of doc.meshes || []) {
        primitives += mesh.primitives?.length || 0;
        for (const primitive of mesh.primitives || []) targets += primitive.targets?.length || 0;
    }
    if (primitives > 128 * limits.rigScale || targets > 512 * limits.rigScale || (doc.skins?.length || 0) > 32 * limits.rigScale) throw new Error('Avatar exceeds rig budget');
    for (const skin of doc.skins || []) if ((skin.joints?.length || 0) > 256 * limits.rigScale) throw new Error('Avatar exceeds joint budget');
    const parents = new Set();
    const walk = (index, ancestors = new Set()) => {
        if (!Number.isInteger(index) || !doc.nodes?.[index] || ancestors.has(index) || ancestors.size > 64) throw new Error('Invalid avatar hierarchy');
        const next = new Set(ancestors); next.add(index);
        for (const child of doc.nodes[index].children || []) walk(child, next);
    };
    for (let i = 0; i < (doc.nodes?.length || 0); i++) {
        for (const child of doc.nodes[i].children || []) {
            if (parents.has(child)) throw new Error('Avatar node has multiple parents');
            parents.add(child);
        }
        walk(i);
    }
    let elements = 0;
    for (const accessor of doc.accessors || []) {
        if (!Number.isSafeInteger(accessor.count) || accessor.count < 0 || accessor.sparse) throw new Error('Unsupported avatar accessor');
        elements += accessor.count;
    }
    if (elements > limits.elements) throw new Error('Avatar exceeds geometry budget');
    for (const buffer of doc.bufferViews || []) {
        if (buffer.buffer !== 0 || !Number.isSafeInteger(buffer.byteLength) || buffer.byteLength < 0
            || !Number.isSafeInteger(buffer.byteOffset || 0) || (buffer.byteOffset || 0) < 0
            || (buffer.byteOffset || 0) + buffer.byteLength > binLength) throw new Error('Invalid embedded buffer');
    }
    let pixels = 0;
    for (const image of doc.images || []) {
        const buffer = doc.bufferViews?.[image.bufferView];
        if (image.uri || !buffer || !['image/png', 'image/jpeg'].includes(image.mimeType)) throw new Error('Avatar images must be embedded PNG/JPEG');
        const data = new DataView(bytes, binStart + 8 + (buffer.byteOffset || 0), buffer.byteLength);
        let width = 0, height = 0;
        if (image.mimeType === 'image/png' && data.byteLength >= 24 && data.getUint32(0) === 0x89504e47 && data.getUint32(12) === 0x49484452) {
            width = data.getUint32(16); height = data.getUint32(20);
        } else if (image.mimeType === 'image/jpeg' && data.byteLength > 4 && data.getUint16(0) === 0xffd8) {
            let offset = 2;
            while (offset + 9 <= data.byteLength) {
                if (data.getUint8(offset) !== 0xff) break;
                const marker = data.getUint8(offset + 1), size = data.getUint16(offset + 2);
                if ([0xc0, 0xc1, 0xc2].includes(marker)) {
                    height = data.getUint16(offset + 5); width = data.getUint16(offset + 7); break;
                }
                if (size < 2) break;
                offset += size + 2;
            }
        }
        pixels += width * height;
        if (!width || !height || width > limits.textureDimension || height > limits.textureDimension || pixels > limits.texturePixels) throw new Error('Avatar exceeds texture budget');
    }
    return doc;
}

export async function acquireAvatarModel(grid, value, blob = null, { own = false, publicKey = null } = {}) {
    const selection = normalizeAvatarModel(value);
    if (selection.kind !== 'vrm') throw new Error('Select a VRM avatar');
    const limits = await readAvatarLimits(grid, own);
    if (selection.size > limits.bytes) throw new Error(`VRM exceeds your ${limits.bytes / (1024 * 1024)} MiB avatar limit`);
    blob ||= await grid.modules.get('core.files')?.api?.ensureBlob?.(null, selection);
    if (!blob) {
        if (!own && publicKey) {
            // Starting the transfer must not delay showing a cached fallback.
            // Completion wakes the avatar through the owner-scoped module bus.
            void grid.modules.get('core.files')?.api?.requestAvatarTransfer?.(publicKey, selection)
                ?.catch(() => {});
        }
        throw Object.assign(new Error(own ? 'Avatar bytes unavailable; import the original file again'
            : 'Waiting for avatar download from its owner'), { code: 'AVATAR_BYTES_UNAVAILABLE' });
    }
    if (blob.size !== selection.size) throw new Error('Avatar size mismatch');
    const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    const hash = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
    if (hash !== selection.hash) throw new Error('Avatar hash mismatch');
    await validateAvatarBlob(blob, limits);
    const lease = await grid.modules.get('core.assets')?.api?.acquireModelAsset?.(
        `avatar:${selection.hash}`, blob, { name: 'avatar.vrm', mimeType: 'model/vrm' });
    if (!lease?.model || !hasModelAssetRuntime(lease.model)) {
        lease?.release(); throw new Error('Avatar humanoid could not be loaded');
    }
    const model = lease.model;
    try {
        const box = new THREE.Box3().setFromObject(model);
        const size = box.getSize(new THREE.Vector3());
        if (!Number.isFinite(size.y) || size.y < 0.1 || size.y > 100) throw new Error('Invalid avatar bounds');
        const height = getAvatarModelHeight(selection);
        const scale = height / size.y;
        const group = new THREE.Group();
        group.add(model); group.scale.setScalar(scale);
        model.position.y -= box.min.y;
        // VRM 1 faces +Z; Grid's camera/player forward is -Z.
        group.rotation.y = Math.PI;
        const mixer = new THREE.AnimationMixer(model);
        const actions = new Map(Object.entries(VRM_AVATAR_CLIPS).map(([key, name]) => {
            const clip = model.animations.find(item => item.name === name);
            return [key, clip ? mixer.clipAction(clip) : null];
        }));
        // A shared screen-space coverage fade discards the same pixels on
        // every layer, preserving authored depth/alpha and self-occlusion.
        // Alpha blending the whole rig exposes clothing/body interiors.
        const materials = new Set();
        model.traverse(object => {
            for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
                if (material) materials.add(material);
            }
        });
        const fade = { value: 1 };
        const fadeHooks = new Map();
        const animation = new AvatarAnimationController(mixer, actions, height);
        const bones = new Map(getModelAssetHumanoidBones(model).map(({ name, node }) => [name, node]));
        const tracking = new AvatarTracking(bones, getModelAssetExpressionManager(model), undefined, getModelAssetVMCMapper(model));
        const xrTracking = own ? new AvatarXRTracking(group, bones) : null;
        // Capture before this group is parented to the live avatar. XR uses
        // the selected rig's eye height, independently of desktop orbit setup.
        const xrRootOffset = own ? getModelAssetEyePosition(group)?.toArray() : null;
        if (!own) tracking.setOptions({ hips: true, legs: true, smoothing: 0.03, faceSmoothing: 0.03 });
        const planting = own ? new AvatarFootPlanting(group, bones, createAvatarFootGroundSampler(grid), height) : null;
        const emote = createModelAssetEmoteLayer(model);
        const ragdollEnvironment = createAvatarRagdollEnvironment(grid, model, group,
            { bones, toCanonical: getModelAssetVMCMapper(model)?.toCanonical });
        let released = false, remoteTrackingFrame = null, ragdollDeferred = false, remoteRagdoll = false, pendingRuntimeDelta = null;
        return {
            group, model,
            applyRagdollFrame(frame, delta) {
                if (released || !own) return;
                const active = frame?.emote?.type === 'builtin' && frame.emote.id === 'ragdoll';
                if (!active && !ragdollDeferred) return;
                planting?.restore(); planting?.reset('ragdoll'); emote?.restore();
                emote?.apply(frame, delta);
                ragdollDeferred = active;
                group.updateWorldMatrix(true, true);
                if (pendingRuntimeDelta !== null && !isModelPoseManaged(model)) updateModelAssetRuntime(model, pendingRuntimeDelta);
                pendingRuntimeDelta = null;
            },
            getXRRootOffset() { return released || !xrRootOffset ? null : [...xrRootOffset]; },
            getBuiltinEmoteClip(id) {
                const clip = released ? null : getModelAssetBuiltinEmoteClip(model, id);
                if (id === 'ragdoll') clip?.setEnvironment?.(ragdollEnvironment);
                return clip;
            },
            getPhysicsStatus() { return getModelAssetPhysics(model); },
            resetPhysics() { resetModelAssetPhysics(model); },
            setTrackingFrame(frame, options, source = 'model') {
                if (released || !own || xrTracking?.active) return false;
                if (options) tracking.setOptions(options);
                return tracking.receive(frame, source);
            },
            setXRTrackingTargets(targets) {
                if (released || !own) return false;
                const accepted = xrTracking.receive(targets);
                if (accepted && targets === null && xrTracking.owned) {
                    xrTracking.owned = false;
                    tracking.receive({ bones: [], expressions: [] });
                }
                return accepted;
            },
            setTrackingOptions(options) { if (!released && own) tracking.setOptions(options); },
            getSharedTrackingFrame() {
                if (released || !own) return null;
                const frame = tracking.getSharedFrame();
                return frame ? { version: 1, avatarHash: selection.hash, ...frame } : null;
            },
            getFootPlantingState() { return planting?.getStatus() || { active: false, reason: 'remote-avatar', feet: [] }; },
            setOpacity(value) {
                if (released || !Number.isFinite(value)) return;
                fade.value = THREE.MathUtils.clamp(value, 0, 1);
                group.visible = fade.value > 0;
                if (fade.value === 1 || fadeHooks.size) return;
                for (const material of materials) {
                    const compile = material.onBeforeCompile;
                    const cacheKey = material.customProgramCacheKey;
                    const key = cacheKey.call(material);
                    fadeHooks.set(material, { compile, cacheKey });
                    material.onBeforeCompile = function(shader, renderer) {
                        compile.call(this, shader, renderer);
                        shader.uniforms.gridAvatarOpacity = fade;
                        shader.fragmentShader = 'uniform float gridAvatarOpacity;\n' + shader.fragmentShader.replace(
                            /void\s+main\s*\(\s*\)\s*\{/, `$&
    float gridAvatarCoverage = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    if (gridAvatarOpacity < 1.0 && gridAvatarCoverage >= gridAvatarOpacity) discard;`
                        );
                    };
                    material.customProgramCacheKey = () => key + ':grid-avatar-coverage-v1';
                    material.needsUpdate = true;
                }
            },
            update(delta, motion, velocity = null, locomotion = null) {
                if (released) return;
                pendingRuntimeDelta = null;
                ragdollEnvironment.observe(delta);
                planting?.restore();
                emote?.restore();
                tracking.restore();
                const settings = own ? grid.modules.get('core.presence')?.api?.getTrackingSettings?.() : null;
                if (settings) tracking.setOptions(settings);
                const presence = grid.modules.get('core.presence')?.api;
                if (!own) {
                    const incoming = presence?.getRemoteTrackingFrame?.(publicKey) || null;
                    if (incoming !== remoteTrackingFrame) {
                        remoteTrackingFrame = incoming;
                        tracking.receive(incoming || { bones: [], expressions: [] }, 'network');
                    }
                }
                const options = tracking.options;
                const footEnabled = !!planting && selection.animate && options.footPlanting
                    && (!options.enabled || options.strength === 0 || (!options.hips && !options.legs));
                const scene = own ? grid.modules.get('core.scene') : null;
                const grounded = own && (locomotion?.grounded ?? (scene?.walkMode === true && scene.walkGrounded === true && scene.viewMode !== 'flatland'));
                const speed = Number.isFinite(velocity?.x) && Number.isFinite(velocity?.z) ? Math.hypot(velocity.x, velocity.z) : 0;
                const key = selection.animate ? (actions.has(motion) ? motion : 'idle') : 'idle';
                animation.update(delta, key, velocity, footEnabled && grounded && speed > 0.08 ? planting.cadence(speed, key) : null,
                    options.locomotionSmoothing);
                const xrFrame = xrTracking?.sample(options);
                if (xrFrame) tracking.receive(xrFrame);
                tracking.apply(delta);
                const frame = presence?.getEmoteFrame?.(own ? null : publicKey);
                if (!own) {
                    const active = frame?.emote?.id === 'ragdoll';
                    if (remoteRagdoll && !active) getModelAssetBuiltinEmoteClip(model, 'ragdoll')?.dispose?.();
                    remoteRagdoll = active;
                }
                // The local presence pass moves its root after core.entities.
                // Apply world-locked ragdoll poses there, once, after that move.
                if (own && (ragdollDeferred || frame?.emote?.id === 'ragdoll')) ragdollDeferred = true;
                else emote?.apply(frame, delta, !own);
                setModelAssetPhysics(model, own ? presence?.getAvatarPhysicsSettings?.()
                    : presence?.getPresence?.(publicKey)?.avatarPhysics);
                const duration = animation.active?.getClip().duration || 1;
                planting?.update(delta, { enabled: footEnabled && !emote?.fullBody && !ragdollDeferred, grounded, motion: animation.mode, velocity,
                    phase: (animation.active?.time || 0) / duration,
                    frequency: (animation.active?.getEffectiveTimeScale() || 1) / duration });
                // Spring bones consume world transforms, including the avatar's
                // parent rig. Camera presentation never changes that rig.
                group.updateWorldMatrix(true, true);
                if (!isModelPoseManaged(model)) {
                    if (ragdollDeferred) pendingRuntimeDelta = delta;
                    else updateModelAssetRuntime(model, delta);
                }
            },
            release() {
                if (released) return;
                released = true; planting?.restore(); planting?.reset('released'); emote?.restore(); tracking.restore(); mixer.stopAllAction(); mixer.uncacheRoot(model);
                for (const [material, hooks] of fadeHooks) {
                    material.onBeforeCompile = hooks.compile;
                    material.customProgramCacheKey = hooks.cacheKey;
                }
                fadeHooks.clear();
                group.removeFromParent(); lease.release();
            }
        };
    } catch (error) { lease.release(); throw error; }
}

// Keep import validation strict; only presence rendering tries the alternate.
export async function acquireAvatarModelWithFallback(grid, value, options = {}) {
    const selection = normalizeAvatarModel(value);
    try {
        return await acquireAvatarModel(grid, selection, null, options);
    } catch (error) {
        if (selection.kind !== 'vrm' || !selection.fallback) throw error;
        const lease = await acquireAvatarModel(grid, {
            ...selection.fallback, height: selection.height, scale: selection.scale, animate: selection.animate
        }, null, options);
        lease.retryPrimary = error.code === 'AVATAR_BYTES_UNAVAILABLE';
        return lease;
    }
}
