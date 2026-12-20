// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { privacy, webOrigin } from '../users/Privacy.js';
import * as THREE from 'three';
import { createVRMImportedAnimation } from './VRMImportedAnimation.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { PLYLoader } from 'three/examples/jsm/loaders/PLYLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { clone as cloneSkeleton } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';
import { vrmNormalizedRotation } from './VRMPose.js';
import { createVRMTrackingPoseMapper } from './VRMTrackingPose.js';
import { VRMEmoteLayer, VRMAvatarPhysics } from './VRMAvatarControls.js';
import { createVRMAvatarAnimations, createVRMThinkingEmote } from './VRMAvatarAnimations.js';
import { createVRMPostureEmote } from './VRMPostureEmotes.js';
import { createRagdollEmote } from './VRMRagdollEmote.js';
import { BUILTIN_EMOTES } from '../../../../shared/avatar-emotes.js';
import { resolveModelNodePath } from './ModelGraph.js';
import {
    disposeGaussianSplatModels,
    expandGaussianSplatBounds,
    gaussianSplatCount,
    inspectGaussianSplatAsset,
    isGaussianSplatModel,
    isGaussianSplatModelAsset,
    parseGaussianSplatAsset,
    setGaussianSplatOpacity
} from './GaussianSplatSupport.js';
import { describeSourceModelType } from '../files/FileTypeSupport.js';

const MODEL_FORMATS = new Set([
    'glb', 'gltf', 'vrm', 'obj', 'stl', 'ply', 'fbx',
    'spz', 'splat', 'ksplat', 'sog', 'rad'
]);
const MATERIAL_SURFACE_ORIGINAL = Symbol.for('grid.materialSurface.original');
// File entities and component runtimes survive core.assets hot reloads. Keep
// the private controller key stable so the replacement module can continue to
// update and eventually dispose VRMs parsed by the previous module instance.
const MODEL_ASSET_RUNTIME = Symbol.for('grid.modelAsset.runtime');
const MAX_MODEL_RUNTIME_DELTA_SECONDS = 0.1;
const GLB_MAGIC = 0x46546C67;
const GLB_JSON_CHUNK = 0x4E4F534A;
const VRM_GLTF_EXTENSIONS = new Set(['VRM', 'VRMC_vrm']);

// Decoder assets are checked in under public/decoders/ so compressed
// marketplace GLBs work offline; Vite serves public/ under BASE_URL, which
// production builds set to './' so the app can host from a subpath — a
// root-absolute '/decoders/' would 404 there.
const PUBLIC_BASE = (typeof import.meta !== 'undefined' && import.meta.env?.BASE_URL) || '/';
export const DRACO_DECODER_PATH = `${PUBLIC_BASE}${PUBLIC_BASE.endsWith('/') ? '' : '/'}decoders/draco/`;
export const BASIS_TRANSCODER_PATH = `${PUBLIC_BASE}${PUBLIC_BASE.endsWith('/') ? '' : '/'}decoders/basis/`;

let sharedDracoLoader = null;
let sharedKTX2Loader = null;
let ktx2RendererConfigured = false;

function dracoLoader() {
    if (!sharedDracoLoader) {
        sharedDracoLoader = new DRACOLoader().setDecoderPath(DRACO_DECODER_PATH);
    }
    return sharedDracoLoader;
}

function ktx2Loader() {
    if (!sharedKTX2Loader) {
        sharedKTX2Loader = new KTX2Loader().setTranscoderPath(BASIS_TRANSCODER_PATH);
        // Transcoding targets the GPU's compressed-texture formats, which only
        // the live renderer can report. Until configureModelLoaders() provides
        // it, surface an actionable message instead of three's internal one.
        const load = sharedKTX2Loader.load.bind(sharedKTX2Loader);
        sharedKTX2Loader.load = (url, onLoad, onProgress, onError) => {
            if (!ktx2RendererConfigured) {
                const error = new Error(
                    'This model uses KTX2 compressed textures, but no renderer has been '
                    + 'provided for transcoding; core.assets configures it from core.scene'
                );
                if (typeof onError === 'function') {
                    onError(error);
                    return;
                }
                throw error;
            }
            return load(url, onLoad, onProgress, onError);
        };
    }
    return sharedKTX2Loader;
}

/**
 * Provide the live renderer so KTX2/Basis textures can transcode to the
 * formats this GPU supports. core.assets calls this once the scene module is
 * available and again whenever the scene module reloads with a new renderer.
 */
export function configureModelLoaders({ renderer } = {}) {
    if (!renderer) return false;
    ktx2Loader().detectSupport(renderer);
    ktx2RendererConfigured = true;
    return true;
}

/**
 * Every GLTFLoader Grid constructs shares the same Draco/KTX2/meshopt
 * decoders, so compressed glTF assets parse identically through the Model
 * component, file previews, and the AssetManager URL cache.
 */
export function createModelGLTFLoader(manager) {
    return new GLTFLoader(manager)
        .setDRACOLoader(dracoLoader())
        .setKTX2Loader(ktx2Loader())
        .setMeshoptDecoder(MeshoptDecoder)
        // VRM is a GLB-based avatar format. Registering the plugin here keeps
        // MToon, VRM 0.x/1.0 metadata, humanoid bones, spring bones, and node
        // constraints consistent across file previews, components, model
        // graph tools, and the standalone viewer.
        .register((parser) => new VRMLoaderPlugin(parser, {
            // Grid currently animates authored/raw model bones. Copying the
            // untouched normalized humanoid pose back every frame would erase
            // an ordinary Three.js AnimationMixer pose on the same model.
            autoUpdateHumanBones: false
        }));
}

// Model parsers can expand a compact source file into substantially larger CPU
// and GPU allocations. File objects and Model components share these guards so
// attaching an asset through either authoring path has the same safety policy.
export const DEFAULT_INLINE_MODEL_PREVIEW_MAX_BYTES = 50 * 1024 * 1024;
export const INLINE_MODEL_PREVIEW_MAX_VERTICES = 2_000_000;

export function resolveModelPreviewLimit(configured) {
    const value = Number(configured);
    return Number.isFinite(value) && value >= 0
        ? Math.floor(value)
        : DEFAULT_INLINE_MODEL_PREVIEW_MAX_BYTES;
}

// Both guards are user-configurable in Cyberdeck → Data → Previews. An
// unconfigured or malformed value falls back to the built-in budget rather
// than to "no limit".
export function resolveModelVertexLimit(configured) {
    const value = Number(configured);
    return Number.isFinite(value) && value >= 0
        ? Math.floor(value)
        : INLINE_MODEL_PREVIEW_MAX_VERTICES;
}

export function countModelVertices(model) {
    return getModelAssetComplexity(model).total;
}

/**
 * Shared geometry budget used by mesh models and Gaussian splats. The legacy
 * countModelVertices() name remains as an API compatibility alias, but callers
 * can use this richer result to give accurate diagnostics.
 */
export function getModelAssetComplexity(model) {
    let vertices = 0;
    let splats = 0;
    model?.traverse?.((object) => {
        vertices += object.geometry?.attributes?.position?.count || 0;
        if (isGaussianSplatModel(object)) splats += gaussianSplatCount(object);
    });
    const total = vertices + splats;
    return {
        vertices,
        splats,
        total,
        unit: splats > 0 && vertices === 0
            ? 'splats'
            : vertices > 0 && splats === 0
                ? 'vertices'
                : 'renderable points'
    };
}

/** Bounds for ordinary Three.js geometry plus Spark SplatMesh nodes. */
export function getModelAssetBounds(model, target = new THREE.Box3()) {
    target.makeEmpty();
    model?.updateWorldMatrix?.(true, true);
    target.setFromObject(model);
    return expandGaussianSplatBounds(model, target);
}

export function applyModelAssetOpacity(model, opacity) {
    return setGaussianSplatOpacity(model, opacity);
}

const MIME_FORMATS = new Map([
    ['model/gltf-binary', 'glb'],
    ['model/gltf+json', 'gltf'],
    // There is no registered VRM media type; these exact aliases are accepted
    // for producers that use one while .vrm itself remains the primary signal.
    ['model/vrm', 'vrm'],
    ['application/vrm', 'vrm'],
    ['application/x-vrm', 'vrm'],
    ['model/obj', 'obj'],
    ['model/stl', 'stl'],
    ['model/ply', 'ply'],
    ['model/fbx', 'fbx'],
    ['model/vnd.spz', 'spz'],
    ['model/spz', 'spz'],
    ['application/vnd.spz', 'spz'],
    ['application/x-spz', 'spz'],
    ['model/vnd.gaussian-splat', 'splat'],
    ['model/splat', 'splat'],
    ['application/x-splat', 'splat'],
    ['model/vnd.ksplat', 'ksplat'],
    ['application/x-ksplat', 'ksplat'],
    ['model/vnd.sog', 'sog'],
    ['application/x-sog', 'sog'],
    ['model/vnd.rad', 'rad'],
    ['application/x-rad', 'rad']
]);

function extensionOf(filename = '') {
    const clean = String(filename).split(/[?#]/, 1)[0];
    const dot = clean.lastIndexOf('.');
    return dot >= 0 ? clean.slice(dot + 1).toLowerCase() : '';
}

function normalizeMimeType(value = '') {
    return String(value || '').split(';', 1)[0].trim().toLowerCase();
}

/**
 * Resolve one of Grid's supported model formats from file metadata.
 */
export function resolveModelAssetFormat(blob, meta = {}) {
    const explicit = String(meta.format || '').trim().toLowerCase().replace(/^\./, '');
    if (MODEL_FORMATS.has(explicit)) return explicit;
    if (MIME_FORMATS.has(explicit)) return MIME_FORMATS.get(explicit);

    const name = meta.name || meta.filename || blob?.name || '';
    const extension = extensionOf(name);
    // VRMA is a separate animation-asset specification. It is also stored in
    // a glTF binary container, so its filename must take precedence over a
    // generic model/gltf-binary declaration.
    if (extension === 'vrma') return null;
    if (MODEL_FORMATS.has(extension)) return extension;

    const mimeType = normalizeMimeType(meta.mimeType || meta.type || blob?.type);
    if (MIME_FORMATS.has(mimeType)) return MIME_FORMATS.get(mimeType);
    for (const format of MODEL_FORMATS) {
        // Avoid treating model/vrml or model/vrma as VRM. VRML is a different
        // format and VRMA is a separate animation asset specification.
        if (format === 'vrm') continue;
        if (mimeType.includes(format)) return format;
    }
    return null;
}

function gltfDocumentHasVRMExtension(document) {
    if (!document || typeof document !== 'object') return false;
    if (Array.isArray(document.extensionsUsed)
        && document.extensionsUsed.some((name) => VRM_GLTF_EXTENSIONS.has(name))) {
        return true;
    }
    const extensions = document.extensions;
    return !!extensions && typeof extensions === 'object'
        && [...VRM_GLTF_EXTENSIONS].some((name) => Object.hasOwn(extensions, name));
}

/**
 * Detect VRM content before AssetManager decides whether a model can use the
 * shared clone cache. Producers often retain a .glb name or only provide the
 * generic model/gltf-binary MIME type, neither of which identifies VRM.
 */
export async function isVRMModelAsset(blob, meta = {}) {
    const format = resolveModelAssetFormat(blob, meta);
    if (format === 'vrm') return true;
    if ((format !== 'glb' && format !== 'gltf')
        || !blob || typeof blob.arrayBuffer !== 'function') return false;

    try {
        if (format === 'gltf') {
            return gltfDocumentHasVRMExtension(JSON.parse(await blob.text()));
        }

        const header = await blob.slice(0, 20).arrayBuffer();
        if (header.byteLength < 20) return false;
        const view = new DataView(header);
        if (view.getUint32(0, true) !== GLB_MAGIC
            || view.getUint32(4, true) !== 2
            || view.getUint32(16, true) !== GLB_JSON_CHUNK) return false;
        const jsonLength = view.getUint32(12, true);
        if (jsonLength > blob.size - 20) return false;
        const jsonBytes = await blob.slice(20, 20 + jsonLength).arrayBuffer();
        const json = new TextDecoder().decode(jsonBytes).trim();
        return gltfDocumentHasVRMExtension(JSON.parse(json));
    } catch {
        // The model parser owns malformed-file diagnostics. Detection only
        // chooses the safe lease path and must not replace its useful error.
        return false;
    }
}

/**
 * STL and PLY loaders return bare geometry. Wrap it in Grid's standard
 * neutral preview material so every parser returns an Object3D root.
 */
export function createModelGeometryMesh(geometry) {
    if (!geometry?.attributes?.normal) geometry?.computeVertexNormals?.();
    return new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({
        color: 0xb8bcc8,
        roughness: 0.6,
        metalness: 0.2,
        vertexColors: !!geometry?.attributes?.color
    }));
}

/**
 * Parse a model Blob into a standalone Object3D. Resource ownership transfers
 * to the caller, which must eventually call disposeModelAsset().
 */
export async function parseModelAsset(blob, meta = {}, grid = null) {
    if (!blob || typeof blob.arrayBuffer !== 'function') {
        throw new TypeError('A model Blob is required');
    }

    const name = meta.name || meta.filename || blob.name || '';
    const format = resolveModelAssetFormat(blob, meta);
    if (!format) {
        // A modelling application's own project file is a different failure
        // from an unrecognized one, and the user can act on it.
        const source = describeSourceModelType(meta.mimeType || blob.type, name);
        throw new Error(source?.message || `Unsupported model format: ${name || 'unknown'}`);
    }

    // PLY is both an ordinary mesh/point container and the most common
    // uncompressed Gaussian-splat container. Inspect its bounded ASCII header
    // before choosing a parser; explicit splat containers take this path
    // immediately. The Spark renderer then owns their sorting and projection.
    const splatInspection = await inspectGaussianSplatAsset(blob, { ...meta, format });
    if (splatInspection.isGaussianSplat) {
        return await parseGaussianSplatAsset(blob, meta, splatInspection);
    }

    if (format === 'obj') {
        return new OBJLoader().parse(await blob.text());
    }
    if (format === 'stl') {
        return createModelGeometryMesh(new STLLoader().parse(await blob.arrayBuffer()));
    }
    if (format === 'ply') {
        return createModelGeometryMesh(new PLYLoader().parse(await blob.arrayBuffer()));
    }
    // Blob previews must not silently fetch third-party textures. Check the
    // JSON chunk first, then enforce the approved origins at URL resolution.
    const manager = new THREE.LoadingManager();
    const policy = privacy(grid);
    const approved = new Set();
    if (policy && format !== 'fbx') {
        const header = new DataView(await blob.slice(0, 20).arrayBuffer());
        const json = header.byteLength === 20 && header.getUint32(0, true) === GLB_MAGIC
            ? blob.slice(20, 20 + header.getUint32(12, true)) : blob;
        const doc = JSON.parse(await json.text());
        const urls = [...(doc.images || []), ...(doc.buffers || [])].map(item => item?.uri)
            .filter(url => typeof url === 'string' && /^https?:/i.test(url) && webOrigin(url));
        for (const url of new Set(urls.map(webOrigin))) {
            if (await policy.allowScreen(null, url, urls)) approved.add(url);
        }
    }
    manager.setURLModifier(url => {
        if (/^(blob:|data:)/i.test(url) || approved.has(webOrigin(url))) return url;
        throw new Error('Blocked external model resource. Use embedded textures and buffers.');
    });
    if (format === 'fbx') {
        return new FBXLoader(manager).parse(await blob.arrayBuffer(), '');
    }

    // Loading through a temporary object URL preserves the existing GLTFLoader
    // behavior for both binary GLB files and JSON glTF files.
    const url = URL.createObjectURL(blob);
    try {
        const gltf = await new Promise((resolve, reject) => {
            createModelGLTFLoader(manager).load(url, resolve, undefined, reject);
        });
        return prepareModelGLTF(gltf);
    } finally {
        URL.revokeObjectURL(url);
    }
}

/**
 * Finish a GLTFLoader result for Grid's Object3D-based model contract.
 *
 * VRM controllers are deliberately kept on a non-enumerable symbol instead
 * of scene.userData. Three.js JSON-clones userData in Object3D.clone(), while
 * a VRM controller is cyclic and points at the exact bones it was parsed for.
 */
export function prepareModelGLTF(gltf) {
    const scene = gltf?.scene;
    if (!scene?.isObject3D) throw new Error('The glTF asset did not contain a scene');

    const vrm = gltf?.userData?.vrm;
    let avatarClips = [];
    if (vrm && !scene[MODEL_ASSET_RUNTIME]) {
        VRMUtils.removeUnnecessaryVertices(scene);
        VRMUtils.combineSkeletons(scene);
        // Combining morphs rewrites their indices. Preserve authored glTF
        // animation bindings when the file already includes clips.
        if (!gltf.animations?.length) VRMUtils.combineMorphs(vrm);
        // VRM 0.x faces the opposite direction from VRM 1.0. Normalize once at
        // import so both generations have the same local facing in Grid.
        const mapVMCBoneRotation = createVRMTrackingPoseMapper(vrm);
        VRMUtils.rotateVRM0(vrm);
        avatarClips = createVRMAvatarAnimations(vrm);
        let disposed = false;
        let pose = 'authored';
        let authoredPose = null;
        const physics = new VRMAvatarPhysics(vrm);
        let thinkingEmote = null;
        const postureEmotes = new Map();
        const runtime = {
            type: 'vrm',
            mapVMCBoneRotation,
            getBuiltinEmoteClip(id) {
                if (disposed) return null;
                if (id === 'think') return thinkingEmote ||= createVRMThinkingEmote(vrm);
                if (!['sit', 'ragdoll'].includes(id)) return null;
                if (!postureEmotes.has(id)) postureEmotes.set(id, id === 'ragdoll'
                    ? createRagdollEmote(BUILTIN_EMOTES.find(entry => entry.id === id).duration, vrm) : createVRMPostureEmote(vrm, id));
                return postureEmotes.get(id);
            },
            createEmoteLayer() { return disposed ? null : new VRMEmoteLayer(vrm); },
            createImportedAnimation(motion, name) { return disposed ? null : createVRMImportedAnimation(vrm, motion, name); },
            setAvatarPhysics(value) { if (!disposed) physics.set(value); },
            getAvatarPhysics() { return disposed ? null : physics.status(); },
            resetAvatarPhysics() { if (!disposed) physics.reset(); },
            getExpressionManager() { return disposed ? null : vrm.expressionManager; },
            getHumanoidBones() {
                if (disposed) return [];
                return Object.keys(vrm.humanoid?.humanBones || {})
                    .map(name => ({ name, node: vrm.humanoid.getRawBoneNode(name) }))
                    .filter(entry => entry.node?.isObject3D);
            },
            getEyePosition(details = null) {
                if (disposed) return null;
                const bone = name => vrm.humanoid?.getRawBoneNode?.(name);
                const left = bone('leftEye'), right = bone('rightEye');
                if (left && right) {
                    if (details) details.source = 'humanoid-eyes';
                    left.updateWorldMatrix(true, false); right.updateWorldMatrix(true, false);
                    return left.getWorldPosition(new THREE.Vector3()).add(right.getWorldPosition(new THREE.Vector3())).multiplyScalar(0.5);
                }
                const head = bone('head');
                if (!head) return null;
                if (details) details.source = 'humanoid-head';
                head.updateWorldMatrix(true, false);
                return head.getWorldPosition(new THREE.Vector3());
            },
            setPose(nextPose) {
                if (disposed || !vrm.humanoid || !['authored', 'relaxed'].includes(nextPose)) return false;
                if (nextPose === pose) return true;
                if (nextPose === 'relaxed') {
                    authoredPose = {
                        normalized: vrm.humanoid.getNormalizedPose(),
                        raw: vrm.humanoid.getRawPose()
                    };
                    const rotation = (x, y, z) => vrmNormalizedRotation(vrm, x, y, z);
                    vrm.humanoid.setNormalizedPose({
                        leftUpperArm: { rotation: rotation(0, 0, -1.12) },
                        rightUpperArm: { rotation: rotation(0, 0, 1.12) },
                        leftLowerArm: { rotation: rotation(0, -0.08, -0.06) },
                        rightLowerArm: { rotation: rotation(0, 0.08, 0.06) }
                    });
                    // Transfer once. Keep per-frame raw-bone animation ownership
                    // with Grid's AnimationMixer rather than resetting it.
                    const autoUpdate = vrm.humanoid.autoUpdateHumanBones;
                    try {
                        vrm.humanoid.autoUpdateHumanBones = true;
                        vrm.humanoid.update();
                    } finally {
                        vrm.humanoid.autoUpdateHumanBones = autoUpdate;
                    }
                } else if (authoredPose) {
                    vrm.humanoid.setNormalizedPose(authoredPose.normalized);
                    vrm.humanoid.setRawPose(authoredPose.raw);
                    authoredPose = null;
                }
                pose = nextPose;
                vrm.update(0);
                scene.updateMatrixWorld(true);
                return true;
            },
            update(deltaTime) {
                if (disposed) return false;
                const numeric = Number(deltaTime);
                const delta = Number.isFinite(numeric)
                    ? Math.min(MAX_MODEL_RUNTIME_DELTA_SECONDS, Math.max(0, numeric))
                    : 0;
                vrm.update(delta);
                return true;
            },
            dispose() {
                for (const clip of postureEmotes.values()) clip?.dispose?.();
                physics.dispose();
                thinkingEmote = null;
                disposed = true;
            }
        };
        Object.defineProperty(scene, MODEL_ASSET_RUNTIME, {
            value: runtime,
            configurable: true
        });
    }

    // GLTFLoader returns animation clips beside the scene. Preserve them on
    // the Object3D root so file entities, components, and model tools expose
    // the same animation source.
    scene.animations = [...(Array.isArray(gltf.animations) ? gltf.animations : []),
        ...(avatarClips.length ? avatarClips : scene.animations?.filter(clip => clip.name.startsWith('Grid Avatar / ')) || [])];
    markGltfMaterialConvention(scene);
    return scene;
}

export function getModelAssetExpressionManager(model) {
    return model?.[MODEL_ASSET_RUNTIME]?.getExpressionManager?.() || null;
}

export function getModelAssetVMCMapper(model) {
    return model?.[MODEL_ASSET_RUNTIME]?.mapVMCBoneRotation || null;
}

export function createModelAssetEmoteLayer(model) { return model?.[MODEL_ASSET_RUNTIME]?.createEmoteLayer?.() || null; }
export function createModelAssetImportedAnimation(model, motion, name) {
    const clip = model?.[MODEL_ASSET_RUNTIME]?.createImportedAnimation?.(motion, name);
    if (!clip) throw new Error('Imported humanoid animations require a VRM model.');
    return clip;
}
export function getModelAssetBuiltinEmoteClip(model, id) { return model?.[MODEL_ASSET_RUNTIME]?.getBuiltinEmoteClip?.(id) || null; }
export function setModelAssetPhysics(model, value) { model?.[MODEL_ASSET_RUNTIME]?.setAvatarPhysics?.(value); }
export function getModelAssetPhysics(model) { return model?.[MODEL_ASSET_RUNTIME]?.getAvatarPhysics?.() || null; }
export function resetModelAssetPhysics(model) { model?.[MODEL_ASSET_RUNTIME]?.resetAvatarPhysics?.(); }

export function getModelAssetHumanoidBones(model) {
    return model?.[MODEL_ASSET_RUNTIME]?.getHumanoidBones?.() || [];
}

export function hasModelAssetRuntime(model) {
    return typeof model?.[MODEL_ASSET_RUNTIME]?.update === 'function';
}

export function updateModelAssetRuntime(model, deltaTime) {
    return model?.[MODEL_ASSET_RUNTIME]?.update?.(deltaTime) === true;
}

// Optional presentation for a humanoid avatar; ordinary models remain unchanged.
export function setModelAssetPose(model, pose = 'authored') {
    return model?.[MODEL_ASSET_RUNTIME]?.setPose?.(pose) === true;
}

export function getModelAssetEyePosition(model, details = null) {
    let eye = null;
    model?.traverse?.(node => { if (!eye) eye = node[MODEL_ASSET_RUNTIME]?.getEyePosition?.(details) || null; });
    return eye;
}

function disposeModelAssetRuntime(model) {
    const runtime = model?.[MODEL_ASSET_RUNTIME];
    if (!runtime) return false;
    runtime.dispose?.();
    try { delete model[MODEL_ASSET_RUNTIME]; } catch { /* non-critical teardown */ }
    return true;
}

// glTF keeps top-left-origin UVs: GLTFLoader marks flipY=false on textures it
// creates, but a textureless material carries no such witness, so a map added
// later (e.g. by Material / Surface) would render upside down. Stamp the
// convention on every parsed material — userData survives Material.copy, so
// per-lease clones and appearance-component overrides inherit it.
export function markGltfMaterialConvention(root) {
    root?.traverse?.((node) => {
        if (!node?.isMesh || !node.material) return;
        const materials = Array.isArray(node.material) ? node.material : [node.material];
        for (const material of materials) {
            if (!material) continue;
            if (!material.userData || typeof material.userData !== 'object') {
                material.userData = {};
            }
            material.userData.gridTextureFlipY = false;
        }
    });
}

/**
 * Clone a parsed template for an independent scene attachment. SkeletonUtils
 * keeps skinned meshes valid while geometry, materials, and textures remain
 * shared with the reference-counted template.
 */
export function cloneModelAsset(model) {
    if (!model?.isObject3D) throw new TypeError('A parsed Three.js model is required');
    if (isGaussianSplatModel(model)) {
        throw new Error('Gaussian splats require independent renderer-backed instances');
    }
    // SkeletonUtils intentionally shares geometry, materials, and textures.
    // Geometry/textures are safe cache wins, but materials are mutable editor
    // state (for example the existing object color control). Give each lease
    // its own materials while preserving sharing inside that one model.
    return isolateClonedMaterials(cloneSkeleton(model));
}

/**
 * Give one cloned subtree its own materials while preserving material sharing
 * inside that subtree, matching cloneModelAsset's per-lease isolation policy.
 */
function isolateClonedMaterials(clone) {
    const materialClones = new Map();
    clone.traverse?.((object) => {
        const materials = Array.isArray(object.material)
            ? object.material
            : object.material ? [object.material] : [];
        if (!materials.length) return;
        const local = materials.map((material) => {
            if (!materialClones.has(material)) materialClones.set(material, material.clone());
            return materialClones.get(material);
        });
        object.material = Array.isArray(object.material) ? local : local[0];
    });
    return clone;
}

/**
 * Clone one addressed node out of a parsed template instead of the whole
 * model. This is what makes per-node Grid objects affordable: a hundred
 * objects taken from one file share a single parsed template and a single set
 * of geometry and textures, and each pays only for its own subtree.
 *
 * A skinned mesh is only valid alongside the skeleton it is bound to, so a
 * subtree whose bones live outside it is refused rather than silently cloned
 * into a broken skin. Callers use the model graph's atomic roots to pick a
 * node that can be extracted.
 */
export function cloneModelAssetNode(root, nodePath, { includeDescendants = true } = {}) {
    if (!root?.isObject3D) throw new TypeError('A parsed Three.js model is required');
    const node = resolveModelNodePath(root, nodePath);
    if (!node) throw new Error(`This model has no node '${nodePath}'`);

    // The skeleton check has to run for both shapes. A shallow clone of a
    // skinned mesh keeps pointing at the template's bones, and the template is
    // never added to a scene, so the mesh would hold its bind pose forever —
    // a silent visual bug rather than an error.
    const inside = new Set();
    if (includeDescendants) node.traverse((descendant) => inside.add(descendant));
    else inside.add(node);
    for (const descendant of inside) {
        if (!descendant.isSkinnedMesh) continue;
        const bones = descendant.skeleton?.bones || [];
        if (!bones.every((bone) => inside.has(bone))) {
            throw new Error(
                `'${node.name || nodePath}' cannot be separated from the rest of this model `
                + 'because its skeleton extends outside it'
            );
        }
    }

    if (!includeDescendants) {
        // Geometry stays shared with the template; only the material is private.
        return isolateClonedMaterials(node.clone(false));
    }

    const clone = isolateClonedMaterials(cloneSkeleton(node));
    // Animation clips live on the parsed root. A subtree kept whole because it
    // is skinned or animated needs them on its own root, because the existing
    // Model Animation component finds its mixer source by looking for the
    // nearest node carrying a non-empty `.animations` array.
    if (Array.isArray(root.animations) && root.animations.length) {
        clone.animations = root.animations.slice();
    }
    return clone;
}

/**
 * Material / Surface components temporarily replace mesh material pointers
 * with private clones. Model disposal can race the component's next frame when
 * an attached model is rebuilt, so unwrap those clones before deciding which
 * resources the model owns. The symbol avoids serializing runtime pointers.
 */
export function unwrapMaterialSurfaceOverrides(model) {
    const disposed = new Set();
    model?.traverse?.((object) => {
        const source = Array.isArray(object.material)
            ? object.material
            : object.material ? [object.material] : [];
        if (!source.some((material) => material?.[MATERIAL_SURFACE_ORIGINAL])) return;
        const restored = source.map((material) => {
            let current = material;
            while (current?.[MATERIAL_SURFACE_ORIGINAL]) {
                const override = current;
                current = override[MATERIAL_SURFACE_ORIGINAL];
                delete override[MATERIAL_SURFACE_ORIGINAL];
                if (!disposed.has(override)) {
                    disposed.add(override);
                    override.dispose?.();
                }
            }
            return current;
        });
        object.material = Array.isArray(object.material) ? restored : restored[0];
    });
    return disposed.size;
}

/**
 * Release resources unique to a leased clone without touching geometry or
 * textures shared by the cached parsed template.
 */
export function disposeModelAssetInstance(model) {
    if (!model) return;
    if (disposeGaussianSplatModels(model) > 0) {
        model.removeFromParent?.();
        return;
    }
    disposeModelAssetRuntime(model);
    unwrapMaterialSurfaceOverrides(model);
    const materials = new Set();
    const boneTextures = new Set();
    model.traverse?.((object) => {
        const objectMaterials = Array.isArray(object.material)
            ? object.material
            : [object.material];
        for (const material of objectMaterials) {
            if (material && !materials.has(material)) {
                materials.add(material);
                material.dispose?.();
            }
        }
        const boneTexture = object.skeleton?.boneTexture;
        if (boneTexture && !boneTextures.has(boneTexture)) {
            boneTextures.add(boneTexture);
            boneTexture.dispose?.();
        }
    });
    model.removeFromParent?.();
}

function disposeTextureValue(value, textures, visited) {
    if (!value || typeof value !== 'object') return;
    if (value.isTexture) {
        if (!textures.has(value)) {
            textures.add(value);
            value.dispose?.();
        }
        return;
    }
    if (visited.has(value)) return;
    visited.add(value);

    if (Array.isArray(value)) {
        for (const item of value) disposeTextureValue(item, textures, visited);
        return;
    }

    // Shader uniforms nest textures under `{ value }`. Ordinary material
    // properties are scanned by the caller and do not need a general walk of
    // every Three.js object, which could follow large cyclic renderer graphs.
    if (Object.prototype.hasOwnProperty.call(value, 'value')) {
        disposeTextureValue(value.value, textures, visited);
    }
}

/**
 * Dispose every GPU resource owned by a parsed model exactly once and detach
 * the model from its parent. This is intended for independently parsed models
 * or the shared template after its final lease is released.
 */
export function disposeModelAsset(model) {
    if (!model) return;
    disposeGaussianSplatModels(model);
    disposeModelAssetRuntime(model);
    unwrapMaterialSurfaceOverrides(model);
    const geometries = new Set();
    const materials = new Set();
    const textures = new Set();
    const visitedTextureValues = new Set();

    model.traverse?.((object) => {
        const geometry = object.geometry;
        if (geometry && !geometries.has(geometry)) {
            geometries.add(geometry);
            geometry.dispose?.();
        }

        const objectMaterials = Array.isArray(object.material)
            ? object.material
            : [object.material];
        for (const material of objectMaterials) {
            if (!material || materials.has(material)) continue;
            materials.add(material);
            for (const value of Object.values(material)) {
                disposeTextureValue(value, textures, visitedTextureValues);
            }
            for (const uniform of Object.values(material.uniforms || {})) {
                disposeTextureValue(uniform, textures, visitedTextureValues);
            }
            material.dispose?.();
        }

        const boneTexture = object.skeleton?.boneTexture;
        if (boneTexture && !textures.has(boneTexture)) {
            textures.add(boneTexture);
            boneTexture.dispose?.();
        }
    });

    model.removeFromParent?.();
}

export { isGaussianSplatModel, isGaussianSplatModelAsset };
