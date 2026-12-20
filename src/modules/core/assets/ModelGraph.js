// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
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

// Longest node path a component may store. Deep Blender hierarchies are well
// inside this; the bound exists so a persisted property cannot grow unbounded.
export const MODEL_NODE_PATH_MAX_LENGTH = 512;

const MAX_GRAPH_NODES = 20000;

/**
 * A node's durable address inside a model: one `name[siblingIndex]` segment
 * per level below the root, joined by '/'. The root itself is ''.
 *
 * The material-slot scheme in RenderFeatureManager cannot serve this. It walks
 * up while a parent exists, so for model content it measures from the live
 * scene root and embeds Grid's own wrapper groups; its ids change when a
 * component is recreated or a sibling is added. A path measured from the parsed
 * root is a property of the file instead of the scene, so every lease of one
 * asset hash agrees on it, it survives save and reload, and it stays readable
 * enough to match against the source file after re-exporting from Blender.
 */
export function modelNodePath(node, root) {
    if (!node?.isObject3D || !root?.isObject3D) return null;
    if (node === root) return '';
    const segments = [];
    for (let current = node; current && current !== root; current = current.parent) {
        const parent = current.parent;
        if (!parent) return null; // node is not inside root
        const index = parent.children.indexOf(current);
        const name = String(current.name || current.type || 'node').replaceAll('/', '_');
        segments.push(`${name}[${index}]`);
    }
    return segments.reverse().join('/');
}

/**
 * Resolve a path produced by modelNodePath against a parsed root or any clone
 * of one. Returns null rather than guessing when the path does not match, so a
 * replaced asset surfaces as an error instead of the wrong geometry.
 */
export function resolveModelNodePath(root, path) {
    if (!root?.isObject3D || typeof path !== 'string') return null;
    if (path === '') return root;

    let current = root;
    for (const segment of path.split('/')) {
        const match = /^(.*)\[(\d+)\]$/.exec(segment);
        if (!match) return null;
        const [, name, rawIndex] = match;
        const child = current.children?.[Number(rawIndex)];
        if (!child) return null;
        const childName = String(child.name || child.type || 'node').replaceAll('/', '_');
        if (childName !== name) return null;
        current = child;
    }
    return current;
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
    return 'empty';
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
    return {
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
        },
        // glTF uses negative scale for mirroring and Grid's attachment
        // properties reject it, so record the fact here rather than making
        // every consumer rediscover it from the numbers.
        mirrored: node.scale.x * node.scale.y * node.scale.z < 0
    };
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
        key !== 'entityId' && key !== 'componentId' && key !== 'gridTextureFlipY');
    if (!entries.length) return null;
    try {
        return JSON.parse(JSON.stringify(Object.fromEntries(entries)));
    } catch {
        return null;
    }
}

/**
 * Map animation clips onto the nodes their tracks drive. PropertyBinding
 * resolves a track by node NAME, which is why an animated node cannot be moved
 * out of its mixer's subtree and why renaming one silently breaks its clip.
 */
function indexClipTargets(clips, nodesByName) {
    const animated = new Set();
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
            for (const path of matches) {
                targets.add(path);
                animated.add(path);
            }
        }
        described.push({
            name: String(clip.name || ''),
            duration: roundFloat(clip.duration),
            trackCount: clip.tracks.length,
            unresolvedTracks: unresolved,
            targets: [...targets].sort()
        });
    }
    return { clips: described, animated };
}

function lowestCommonAncestor(nodes, root) {
    const chains = nodes.map((node) => {
        const chain = [];
        for (let current = node; current; current = current.parent) {
            chain.unshift(current);
            if (current === root) break;
        }
        return chain;
    });
    if (!chains.length) return root;
    let common = null;
    for (let depth = 0; ; depth += 1) {
        const candidate = chains[0][depth];
        if (!candidate) break;
        if (!chains.every((chain) => chain[depth] === candidate)) break;
        common = candidate;
    }
    return common || root;
}

/**
 * Subtrees that cannot be split into separate Grid objects.
 *
 * Three kinds of cohesion, all structural rather than stylistic:
 *
 * - **Skinning.** A SkinnedMesh deforms against the bones it was bound to. A
 *   clone that leaves its bones behind references the template's bones, and the
 *   template is never in a scene, so the mesh would hold its template pose
 *   forever. The mesh and every bone of its skeleton stay together.
 * - **Animation.** Clip tracks resolve by node name within one mixer root, so
 *   every node a clip drives stays with the rest of that clip's targets.
 * - **Mirroring.** Grid's attachment properties reject negative and near-zero
 *   scale, so a mirrored node is kept inside its parent rather than promoted to
 *   an object that could not represent its own transform.
 *
 * Each island is reported by the path of its root; everything under that root
 * belongs to it.
 */
function computeCohesionIslands(root, nodes, nodeByPath, clipsByPath) {
    const islandRoots = new Set();

    root.traverse((node) => {
        if (!node.isSkinnedMesh) return;
        const members = [node, ...(node.skeleton?.bones || [])].filter(Boolean);
        const anchor = lowestCommonAncestor(members, root);
        const path = modelNodePath(anchor, root);
        if (path !== null) islandRoots.add(path);
    });

    for (const clip of clipsByPath) {
        if (clip.targets.length < 1) continue;
        const targets = clip.targets.map((path) => nodeByPath.get(path)).filter(Boolean);
        if (!targets.length) continue;
        const anchor = lowestCommonAncestor(targets, root);
        const path = modelNodePath(anchor, root);
        if (path !== null) islandRoots.add(path);
    }

    for (const descriptor of nodes) {
        if (!descriptor.transform.mirrored) continue;
        const node = nodeByPath.get(descriptor.path);
        const anchor = node?.parent && node.parent !== root ? node.parent : node;
        const path = modelNodePath(anchor, root);
        if (path !== null) islandRoots.add(path);
    }

    // An island nested inside another island is redundant: the outer one
    // already keeps it whole.
    const reduced = [...islandRoots].filter((path) => ![...islandRoots].some((other) =>
        other !== path && (other === '' || path.startsWith(`${other}/`))));

    const memberOf = new Map();
    for (const islandPath of reduced) {
        const node = nodeByPath.get(islandPath);
        node?.traverse?.((descendant) => {
            const path = modelNodePath(descendant, root);
            if (path !== null && !memberOf.has(path)) memberOf.set(path, islandPath);
        });
    }
    return { islandRoots: reduced.sort(), memberOf };
}

/**
 * Produce a serializable description of a parsed model's structure.
 *
 * `root` is a parsed template or a lease clone; both address nodes the same
 * way. Clips default to the ones `parseModelAsset` preserves on the root.
 */
export function describeModelGraph(root, { clips = root?.animations, maxNodes = MAX_GRAPH_NODES } = {}) {
    if (!root?.isObject3D) throw new TypeError('A parsed Three.js model root is required');

    const nodeByPath = new Map();
    const nodesByName = new Map();
    const ordered = [];
    let truncated = false;

    root.traverse((node) => {
        if (ordered.length >= maxNodes) {
            truncated = true;
            return;
        }
        const path = modelNodePath(node, root);
        if (path === null) return;
        ordered.push({ node, path });
        nodeByPath.set(path, node);
        const name = node.name || '';
        if (!nodesByName.has(name)) nodesByName.set(name, []);
        nodesByName.get(name).push(path);
    });

    const { clips: describedClips, animated } = indexClipTargets(clips, nodesByName);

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

    const nodes = ordered.map(({ node, path }) => {
        const parent = node.parent && nodeByPath.has(modelNodePath(node.parent, root))
            ? modelNodePath(node.parent, root)
            : null;
        const descriptor = {
            path,
            parent: path === '' ? null : parent,
            name: String(node.name || ''),
            kind: nodeKind(node),
            visible: node.visible !== false,
            transform: describeTransform(node),
            animated: animated.has(path)
        };

        if (node.isMesh || node.isPoints || node.isLine) {
            meshCount += 1;
            const vertices = node.geometry?.attributes?.position?.count || 0;
            const triangles = node.isMesh ? countTriangles(node.geometry) : 0;
            vertexCount += vertices;
            triangleCount += triangles;
            descriptor.mesh = {
                vertexCount: vertices,
                triangleCount: triangles,
                materials: materialsOf(node).map(registerMaterial).filter((value) => value !== null),
                morphTargetCount: Object.keys(node.morphTargetDictionary || {}).length,
                instanceCount: node.isInstancedMesh ? node.count : 0
            };
        }
        if (node.isLight) descriptor.light = describeLight(node);
        if (node.isCamera) descriptor.camera = describeCamera(node);
        if (node.isSkinnedMesh) descriptor.skin = { boneCount: node.skeleton?.bones?.length || 0 };

        const extras = sourceExtras(node);
        if (extras) descriptor.extras = extras;
        return descriptor;
    });

    const { islandRoots, memberOf } = computeCohesionIslands(
        root, nodes, nodeByPath, describedClips);
    for (const descriptor of nodes) {
        const island = memberOf.get(descriptor.path) ?? null;
        descriptor.island = island;
        descriptor.islandRoot = island === descriptor.path;
    }

    // The Model component normalizes an attached model by fitting its longest
    // dimension and re-centering it. Unpack has to reproduce exactly that on
    // the root object or the model changes size and origin the moment it is
    // opened up, so the bounds it derives from travel with the description.
    const box = new THREE.Box3().setFromObject(root);
    const size = box.isEmpty() ? new THREE.Vector3() : box.getSize(new THREE.Vector3());
    const center = box.isEmpty() ? new THREE.Vector3() : box.getCenter(new THREE.Vector3());

    return {
        version: MODEL_GRAPH_VERSION,
        truncated,
        bounds: {
            empty: box.isEmpty(),
            size: { x: roundFloat(size.x), y: roundFloat(size.y), z: roundFloat(size.z) },
            center: { x: roundFloat(center.x), y: roundFloat(center.y), z: roundFloat(center.z) }
        },
        nodeCount: nodes.length,
        meshCount,
        vertexCount,
        triangleCount,
        materials,
        clips: describedClips,
        islandRoots,
        nodes
    };
}

/**
 * The paths of a node and everything under it, in the same order
 * describeModelGraph reports them.
 */
export function collectSubtreePaths(graph, path) {
    const nodes = graph?.nodes || [];
    const start = nodes.findIndex((node) => node.path === path);
    if (start < 0) return [];
    const collected = [path];
    const prefix = path === '' ? '' : `${path}/`;
    for (const node of nodes) {
        if (node.path === path) continue;
        if (path === '' || node.path.startsWith(prefix)) collected.push(node.path);
    }
    return collected;
}
