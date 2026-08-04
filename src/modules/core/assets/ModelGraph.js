import * as THREE from 'three';

/**
 * Structural description of a parsed model asset.
 *
 * Grid attaches an imported model as one opaque Three.js subtree. Everything
 * the source file expressed as structure — child nodes, meshes, materials,
 * lights, cameras, skinning, clip targets — lives only as live Three.js objects
 * with no Grid identity. This module turns a parsed root into a serializable
 * description of that structure, which is the shared input for the model graph
 * inspector, per-node component addressing, and unpacking a model into objects.
 *
 * Nothing here mutates geometry, materials, or textures: those are shared with
 * the reference-counted parsed template and belong to every other lease of the
 * same asset hash.
 */

export const MODEL_GRAPH_VERSION = 1;

// Node identity has to survive cloning, hot reload, and a save/restore cycle,
// and it has to mean the same thing for every lease of one asset hash. A path
// built from names and sibling indices (the material-slot scheme in
// RenderFeatureManager) does not: it is measured from the live scene root, so
// it changes when the component wrapper groups change or siblings are added.
// Instead the parsed template is stamped once, in deterministic pre-order, and
// Object3D.copy() deep-clones userData so every lease inherits the same index.
export const MODEL_NODE_INDEX_KEY = 'gridModelNodeIndex';

const MAX_GRAPH_NODES = 20000;

/**
 * Assign stable indices to every node of a parsed template, in place.
 * Called once per parse, before any lease is cloned.
 */
export function stampModelNodeIndices(root) {
    if (!root?.isObject3D) return 0;
    let index = 0;
    root.traverse((node) => {
        if (!node.userData || typeof node.userData !== 'object') node.userData = {};
        node.userData[MODEL_NODE_INDEX_KEY] = index;
        index += 1;
    });
    return index;
}

/**
 * Resolve a stamped node inside a parsed root or one of its clones.
 */
export function findModelNodeByIndex(root, index) {
    if (!root?.isObject3D || !Number.isInteger(index) || index < 0) return null;
    let found = null;
    root.traverse((node) => {
        if (found) return;
        if (node.userData?.[MODEL_NODE_INDEX_KEY] === index) found = node;
    });
    return found;
}

function nodeKind(node) {
    if (node.isSkinnedMesh) return 'skinned-mesh';
    if (node.isInstancedMesh) return 'instanced-mesh';
    if (node.isMesh) return 'mesh';
    if (node.isPoints) return 'points';
    if (node.isLine) return 'line';
    if (node.isBone) return 'bone';
    if (node.isLight) return 'light';
    if (node.isCamera) return 'camera';
    return 'group';
}

function materialsOf(node) {
    if (!node.material) return [];
    return Array.isArray(node.material) ? node.material : [node.material];
}

function countTriangles(geometry) {
    if (!geometry) return 0;
    const indexed = geometry.index?.count;
    if (Number.isFinite(indexed)) return Math.floor(indexed / 3);
    const positions = geometry.attributes?.position?.count;
    return Number.isFinite(positions) ? Math.floor(positions / 3) : 0;
}

function roundFloat(value) {
    // Six decimals is well inside float32 precision and keeps a descriptor
    // stable enough to diff and cheap enough to persist.
    return Number.isFinite(value) ? Math.round(value * 1e6) / 1e6 : 0;
}

function describeTransform(node) {
    const transform = {
        position: {
            x: roundFloat(node.position.x),
            y: roundFloat(node.position.y),
            z: roundFloat(node.position.z)
        },
        quaternion: {
            x: roundFloat(node.quaternion.x),
            y: roundFloat(node.quaternion.y),
            z: roundFloat(node.quaternion.z),
            w: roundFloat(node.quaternion.w)
        },
        scale: {
            x: roundFloat(node.scale.x),
            y: roundFloat(node.scale.y),
            z: roundFloat(node.scale.z)
        }
    };
    // glTF uses negative scale for mirroring and Grid's attachment properties
    // reject it, so record the fact here rather than making every consumer
    // rediscover it from the numbers.
    transform.mirrored = node.scale.x * node.scale.y * node.scale.z < 0;
    return transform;
}

function describeLight(light) {
    const description = {
        type: light.isDirectionalLight ? 'directional'
            : light.isSpotLight ? 'spot'
                : light.isPointLight ? 'point'
                    : light.isHemisphereLight ? 'hemisphere'
                        : light.isAmbientLight ? 'ambient'
                            : light.isRectAreaLight ? 'rect-area' : 'other',
        color: `#${light.color?.getHexString?.() || 'ffffff'}`,
        intensity: roundFloat(light.intensity)
    };
    if (Number.isFinite(light.distance)) description.distance = roundFloat(light.distance);
    if (Number.isFinite(light.decay)) description.decay = roundFloat(light.decay);
    if (Number.isFinite(light.angle)) description.angle = roundFloat(light.angle);
    if (Number.isFinite(light.penumbra)) description.penumbra = roundFloat(light.penumbra);
    if (light.groundColor) description.groundColor = `#${light.groundColor.getHexString()}`;
    return description;
}

function describeCamera(camera) {
    if (camera.isOrthographicCamera) {
        return {
            type: 'orthographic',
            left: roundFloat(camera.left),
            right: roundFloat(camera.right),
            top: roundFloat(camera.top),
            bottom: roundFloat(camera.bottom),
            near: roundFloat(camera.near),
            far: roundFloat(camera.far)
        };
    }
    return {
        type: 'perspective',
        fov: roundFloat(camera.fov),
        aspect: roundFloat(camera.aspect),
        near: roundFloat(camera.near),
        far: roundFloat(camera.far)
    };
}

/**
 * glTF `extras` land in Object3D.userData. Strip Grid's own stamps so a
 * descriptor reports only what the source file authored.
 */
function sourceExtras(node) {
    const userData = node.userData;
    if (!userData || typeof userData !== 'object') return null;
    const entries = Object.entries(userData).filter(([key]) =>
        key !== MODEL_NODE_INDEX_KEY
        && key !== 'entityId'
        && key !== 'componentId'
        && key !== 'gridTextureFlipY');
    if (!entries.length) return null;
    try {
        return JSON.parse(JSON.stringify(Object.fromEntries(entries)));
    } catch {
        return null;
    }
}

/**
 * Map animation clips onto the nodes their tracks drive. PropertyBinding
 * resolves a track by node NAME, which is why renaming a decomposed node
 * silently breaks its animation.
 */
function indexClipTargets(clips, nodesByName) {
    const animatedIndices = new Set();
    const described = [];
    for (const clip of Array.isArray(clips) ? clips : []) {
        if (!clip?.tracks) continue;
        const targets = new Set();
        let unresolved = 0;
        for (const track of clip.tracks) {
            let parsed = null;
            try {
                parsed = THREE.PropertyBinding.parseTrackName(track.name);
            } catch {
                unresolved += 1;
                continue;
            }
            const matches = nodesByName.get(parsed?.nodeName) || [];
            if (!matches.length) {
                unresolved += 1;
                continue;
            }
            for (const index of matches) {
                targets.add(index);
                animatedIndices.add(index);
            }
        }
        described.push({
            name: String(clip.name || ''),
            duration: roundFloat(clip.duration),
            trackCount: clip.tracks.length,
            unresolvedTracks: unresolved,
            targets: [...targets].sort((a, b) => a - b)
        });
    }
    return { clips: described, animatedIndices };
}

/**
 * A SkinnedMesh is only valid alongside the skeleton it is bound to, and
 * SkeletonUtils.clone preserves that by cloning a whole root. Any subtree that
 * holds both a skinned mesh and its bones therefore cannot be split into
 * separate Grid objects: mark the lowest ancestor covering each skin so
 * consumers can treat it as one indivisible unit.
 */
function markSkinAtomicRoots(root, nodeByIndex, indexOf) {
    const atomicRoots = new Set();
    root.traverse((node) => {
        if (!node.isSkinnedMesh) return;
        const members = [node, ...(node.skeleton?.bones || [])].filter(Boolean);
        const ancestorChains = members.map((member) => {
            const chain = [];
            for (let current = member; current; current = current.parent) {
                chain.unshift(current);
                if (current === root) break;
            }
            return chain;
        });
        if (!ancestorChains.length) return;
        let common = null;
        for (let depth = 0; ; depth += 1) {
            const candidate = ancestorChains[0][depth];
            if (!candidate) break;
            if (!ancestorChains.every((chain) => chain[depth] === candidate)) break;
            common = candidate;
        }
        // A skeleton whose bones live outside the parsed root (or a mesh with no
        // shared ancestor) can only be kept whole by treating the root itself
        // as indivisible.
        const anchor = common || root;
        const index = indexOf(anchor);
        if (index !== null) atomicRoots.add(index);
    });

    const atomicIndices = new Set();
    for (const rootIndex of atomicRoots) {
        const node = nodeByIndex.get(rootIndex);
        node?.traverse?.((descendant) => {
            const index = indexOf(descendant);
            if (index !== null) atomicIndices.add(index);
        });
    }
    return { atomicRoots, atomicIndices };
}

/**
 * Produce a serializable description of a parsed model's structure.
 *
 * `root` is a parsed template or a lease clone; both carry the same stamped
 * node indices. Clips default to the ones `parseModelAsset` preserves on the
 * root.
 */
export function describeModelGraph(root, { clips = root?.animations, maxNodes = MAX_GRAPH_NODES } = {}) {
    if (!root?.isObject3D) throw new TypeError('A parsed Three.js model root is required');

    const nodeByIndex = new Map();
    const indexByNode = new Map();
    const nodesByName = new Map();
    const ordered = [];
    let truncated = false;

    root.traverse((node) => {
        if (ordered.length >= maxNodes) {
            truncated = true;
            return;
        }
        const stamped = node.userData?.[MODEL_NODE_INDEX_KEY];
        const index = Number.isInteger(stamped) ? stamped : ordered.length;
        ordered.push(node);
        nodeByIndex.set(index, node);
        indexByNode.set(node, index);
        const name = node.name || '';
        if (!nodesByName.has(name)) nodesByName.set(name, []);
        nodesByName.get(name).push(index);
    });

    const indexOf = (node) => (indexByNode.has(node) ? indexByNode.get(node) : null);
    const { clips: describedClips, animatedIndices } = indexClipTargets(clips, nodesByName);
    const { atomicRoots, atomicIndices } = markSkinAtomicRoots(root, nodeByIndex, indexOf);

    const materials = [];
    const materialIndexBySource = new Map();
    const registerMaterial = (material) => {
        if (!material) return null;
        if (materialIndexBySource.has(material)) return materialIndexBySource.get(material);
        const index = materials.length;
        materialIndexBySource.set(material, index);
        materials.push({
            index,
            name: String(material.name || ''),
            kind: material.type || 'Material',
            transparent: !!material.transparent,
            // ShaderMaterial cannot be written back out by GLTFExporter, so a
            // consumer planning an export needs to know before it starts.
            exportable: material.isMeshStandardMaterial === true
                || material.isMeshPhysicalMaterial === true
                || material.isMeshBasicMaterial === true
        });
        return index;
    };

    let meshCount = 0;
    let vertexCount = 0;
    let triangleCount = 0;

    const nodes = ordered.map((node) => {
        const index = indexOf(node);
        const kind = nodeKind(node);
        const descriptor = {
            index,
            parent: node.parent && indexByNode.has(node.parent) ? indexOf(node.parent) : null,
            name: String(node.name || ''),
            kind,
            visible: node.visible !== false,
            transform: describeTransform(node),
            animated: animatedIndices.has(index),
            atomic: atomicIndices.has(index),
            atomicRoot: atomicRoots.has(index)
        };

        const nodeMaterials = materialsOf(node);
        if (node.isMesh || node.isPoints || node.isLine) {
            meshCount += 1;
            const vertices = node.geometry?.attributes?.position?.count || 0;
            const triangles = node.isMesh ? countTriangles(node.geometry) : 0;
            vertexCount += vertices;
            triangleCount += triangles;
            descriptor.mesh = {
                vertexCount: vertices,
                triangleCount: triangles,
                materials: nodeMaterials.map(registerMaterial).filter((value) => value !== null),
                morphTargetCount: Object.keys(node.morphTargetDictionary || {}).length,
                instanceCount: node.isInstancedMesh ? node.count : 0
            };
        }
        if (node.isLight) descriptor.light = describeLight(node);
        if (node.isCamera) descriptor.camera = describeCamera(node);
        if (node.isSkinnedMesh) {
            descriptor.skin = { boneCount: node.skeleton?.bones?.length || 0 };
        }

        const extras = sourceExtras(node);
        if (extras) descriptor.extras = extras;
        return descriptor;
    });

    return {
        version: MODEL_GRAPH_VERSION,
        truncated,
        nodeCount: nodes.length,
        meshCount,
        vertexCount,
        triangleCount,
        materials,
        clips: describedClips,
        nodes
    };
}

/**
 * The indices of a node and everything under it, in the same order
 * describeModelGraph reports them.
 */
export function collectSubtreeIndices(graph, index) {
    const childrenByParent = new Map();
    for (const node of graph?.nodes || []) {
        if (node.parent === null) continue;
        if (!childrenByParent.has(node.parent)) childrenByParent.set(node.parent, []);
        childrenByParent.get(node.parent).push(node.index);
    }
    const collected = [];
    const stack = [index];
    const seen = new Set();
    while (stack.length) {
        const current = stack.pop();
        if (seen.has(current)) continue;
        seen.add(current);
        collected.push(current);
        const children = childrenByParent.get(current) || [];
        for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
    }
    return collected;
}
