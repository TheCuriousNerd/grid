// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { MODEL_NODE_PATH_MAX_LENGTH } from './ModelGraph.js';
import { PREFAB_MAX_OBJECTS } from '../inventory/PrefabLinks.js';

/**
 * Turn a model graph into a prefab definition that places the model as ordinary
 * Grid objects.
 *
 * This module is pure: it reads a serializable graph description and produces a
 * serializable prefab v2 definition plus the warnings a user needs to see
 * before committing. It never touches entities, the scene, or the registry —
 * placement is the existing prefab path, which already preflights types,
 * assets, permissions and IDs, mints fresh IDs, defers component runtimes until
 * the whole graph exists, rolls back a partial failure, and spends one undo
 * entry.
 *
 * The prefab format's hard requirements are met here rather than discovered at
 * placement time: strictly parent-first nodes, exactly one root whose
 * parentNodeId is null, and a parent-attachment component on every non-root
 * node.
 */

// Refuse oversized plans before placement using the same graph budget.
export const MODEL_UNPACK_MAX_OBJECTS = PREFAB_MAX_OBJECTS;

// The transform-only object type a glTF empty, armature root, or collection
// becomes. A primitive would allocate a geometry and a material per node.
export const MODEL_UNPACK_NODE_TYPE = 'core:group';

const LIGHT_INTENSITY_MAX = 100;
const LIGHT_RANGE_MAX = 10000;

// Matrix decomposition readily produces -0, and JSON.stringify writes it as 0.
// A definition that changes when it is persisted would diff against itself, so
// prefab override tracking would report edits nobody made.
function zeroSafe(value) {
    return value === 0 ? 0 : value;
}

function vectorRecord(value, fallback) {
    return {
        x: zeroSafe(Number.isFinite(value?.x) ? value.x : fallback.x),
        y: zeroSafe(Number.isFinite(value?.y) ? value.y : fallback.y),
        z: zeroSafe(Number.isFinite(value?.z) ? value.z : fallback.z)
    };
}

function localMatrixOf(transform) {
    return new THREE.Matrix4().compose(
        new THREE.Vector3(
            transform.position.x, transform.position.y, transform.position.z),
        new THREE.Quaternion(
            transform.quaternion.x, transform.quaternion.y,
            transform.quaternion.z, transform.quaternion.w),
        new THREE.Vector3(transform.scale.x, transform.scale.y, transform.scale.z)
    );
}

function transformRecord(matrix, { origin = false } = {}) {
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    matrix.decompose(position, quaternion, scale);
    const rotation = new THREE.Euler().setFromQuaternion(quaternion, 'XYZ');
    const record = {
        position: origin ? { x: 0, y: 0, z: 0 } : vectorRecord(position, { x: 0, y: 0, z: 0 }),
        rotation: vectorRecord(rotation, { x: 0, y: 0, z: 0 }),
        scale: vectorRecord(scale, { x: 1, y: 1, z: 1 })
    };
    // The exact matrix is the only way a sheared or non-uniformly scaled
    // nested transform survives; the prefab format keeps it as a fallback and
    // drops it for the root, whose position is forced to the origin anyway.
    if (!origin) record.matrix = matrix.elements.map(zeroSafe);
    return record;
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

/**
 * Which nodes become their own Grid object.
 *
 * The model root always does. Below it, descent stops at a cohesion island
 * root: an island is one object that keeps its whole subtree, because skinning,
 * animation binding, or a mirrored transform makes it indivisible.
 */
function selectPromotedNodes(graph, { maxDepth }) {
    const byPath = new Map(graph.nodes.map((node) => [node.path, node]));
    const childrenOf = new Map();
    for (const node of graph.nodes) {
        if (node.parent === null && node.path !== '') continue;
        if (node.path === '') continue;
        if (!childrenOf.has(node.parent)) childrenOf.set(node.parent, []);
        childrenOf.get(node.parent).push(node.path);
    }

    const promoted = [];
    const walk = (path, depth) => {
        const node = byPath.get(path);
        if (!node) return;
        promoted.push({ node, depth, retainsSubtree: node.islandRoot === true });
        // An island keeps everything under it, and a depth limit stops here too.
        if (node.islandRoot) return;
        if (Number.isFinite(maxDepth) && depth >= maxDepth) return;
        for (const child of childrenOf.get(path) || []) walk(child, depth + 1);
    };
    walk('', 0);
    return promoted;
}

/**
 * A node kept by an ancestor rather than promoted still needs its geometry
 * shown. Anything below a promoted node that stopped descending is covered by
 * that node's own subtree clone.
 */
function retainedByAncestor(entry) {
    return entry.retainsSubtree || entry.stoppedAtDepth;
}

function componentId(prefix, index) {
    return `${prefix}-${index}`;
}

function buildVisualComponents(node, { asset, retainsSubtree, index, warnings }) {
    const components = [];

    if (node.kind === 'light' && node.light) {
        const supported = ['point', 'spot', 'directional'];
        if (!supported.includes(node.light.type)) {
            warnings.push(
                `'${node.name || node.path}' is a ${node.light.type} light, which has no Grid `
                + 'equivalent; it becomes a plain object.'
            );
            return components;
        }
        const intensity = clamp(node.light.intensity ?? 1, 0, LIGHT_INTENSITY_MAX);
        if ((node.light.intensity ?? 1) > LIGHT_INTENSITY_MAX) {
            warnings.push(
                `'${node.name || node.path}' has intensity ${node.light.intensity}, above Grid's `
                + `maximum of ${LIGHT_INTENSITY_MAX}; it was clamped and will look dimmer.`
            );
        }
        components.push({
            id: componentId('light', index),
            type: 'light',
            version: 1,
            enabled: true,
            properties: {
                lightType: node.light.type,
                color: node.light.color || '#ffffff',
                intensity,
                distance: clamp(node.light.distance ?? 0, 0, LIGHT_RANGE_MAX),
                decay: clamp(node.light.decay ?? 2, 0, 4),
                angle: clamp(THREE.MathUtils.radToDeg(node.light.angle ?? 0), 1, 89),
                penumbra: clamp(node.light.penumbra ?? 0, 0, 1),
                // glTF points a light down its own -Z, which is also how
                // GLTFLoader builds the node, so the direction is local.
                directionX: 0,
                directionY: 0,
                directionZ: -1
            }
        });
        return components;
    }

    if (node.kind === 'camera' && node.camera) {
        const properties = {
            projection: node.camera.type,
            near: clamp(node.camera.near ?? 0.1, 0.001, 100000),
            far: clamp(node.camera.far ?? 1000, 0.002, 1000000)
        };
        if (node.camera.type === 'perspective') {
            properties.fieldOfView = clamp(node.camera.fov ?? 50, 1, 179);
        } else {
            // Grid drives the orthographic frustum from one height and the live
            // viewport aspect, so an asymmetric glTF frustum is not preserved.
            const height = Math.abs((node.camera.top ?? 1) - (node.camera.bottom ?? -1));
            properties.orthographicSize = clamp(height || 10, 0.001, 100000);
            warnings.push(
                `'${node.name || node.path}' is an orthographic camera; Grid keeps its height `
                + 'but derives width from the viewport, so an asymmetric frustum is not preserved.'
            );
        }
        components.push({
            id: componentId('camera', index),
            type: 'camera',
            version: 1,
            enabled: true,
            properties
        });
        return components;
    }

    const carriesGeometry = node.kind === 'mesh' || node.kind === 'skinned-mesh'
        || node.kind === 'instanced-mesh' || node.kind === 'points' || node.kind === 'line';
    if (!carriesGeometry && !retainsSubtree) return components;

    components.push({
        id: componentId('model-node', index),
        type: 'model-node',
        version: 1,
        enabled: true,
        properties: {
            asset,
            nodePath: node.path,
            nodeName: node.name || '',
            includeDescendants: retainsSubtree,
            showNode: true,
            replaceBaseVisual: true,
            castShadow: true,
            receiveShadow: true,
            offsetX: 0,
            offsetY: 0,
            offsetZ: 0,
            rotationX: 0,
            rotationY: 0,
            rotationZ: 0,
            opacity: 1,
            wireframe: false,
            doubleSided: false
        }
    });
    return components;
}

function attachmentComponent(index, localMatrix) {
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    localMatrix.decompose(position, quaternion, scale);
    const rotation = new THREE.Euler().setFromQuaternion(quaternion, 'XYZ');
    return {
        id: componentId('parent-attachment', index),
        type: 'parent-attachment',
        version: 1,
        enabled: true,
        properties: {
            // Placement rewrites this to the real parent object ID; the node's
            // parentNodeId is what actually carries the graph.
            parentObjectId: '',
            localX: zeroSafe(position.x),
            localY: zeroSafe(position.y),
            localZ: zeroSafe(position.z),
            localRotationX: zeroSafe(THREE.MathUtils.radToDeg(rotation.x)),
            localRotationY: zeroSafe(THREE.MathUtils.radToDeg(rotation.y)),
            localRotationZ: zeroSafe(THREE.MathUtils.radToDeg(rotation.z)),
            localScaleX: zeroSafe(scale.x),
            localScaleY: zeroSafe(scale.y),
            localScaleZ: zeroSafe(scale.z)
        }
    };
}

/**
 * Plan an unpack.
 *
 * Returns the prefab definition to place, the warnings to show first, and — if
 * the model cannot be unpacked as asked — the reason, with nothing built.
 */
export function planModelUnpack(graph, options = {}) {
    const {
        asset,
        rootName = 'Model',
        maxDepth = Infinity,
        maxObjects = MODEL_UNPACK_MAX_OBJECTS,
        rootTransform = null,
        now = 0,
        authorPublicKey = ''
    } = options;

    if (!graph?.nodes?.length) throw new TypeError('A model graph is required');
    if (!asset?.hash) throw new TypeError('A model asset manifest is required');

    const warnings = [];
    if (graph.truncated) {
        warnings.push(
            'This model has more nodes than Grid inspects; the parts beyond that limit '
            + 'stay inside their nearest unpacked object.'
        );
    }

    const promoted = selectPromotedNodes(graph, { maxDepth });
    if (promoted.length > maxObjects) {
        return {
            definition: null,
            objectCount: promoted.length,
            warnings,
            blocked: `Unpacking this model would create ${promoted.length} objects, above the `
                + `limit of ${maxObjects}. Unpack a smaller part of it, or limit the depth.`
        };
    }

    const byPath = new Map(graph.nodes.map((node) => [node.path, node]));
    const promotedPaths = new Set(promoted.map((entry) => entry.node.path));

    // A node that stopped descending because of the depth limit still has to
    // show what is under it, so it keeps its subtree like an island root does.
    for (const entry of promoted) {
        if (entry.retainsSubtree) continue;
        const hasUnpromotedDescendant = graph.nodes.some((node) =>
            node.path !== entry.node.path
            && node.path.startsWith(entry.node.path === '' ? '' : `${entry.node.path}/`)
            && !promotedPaths.has(node.path));
        entry.stoppedAtDepth = hasUnpromotedDescendant;
    }

    const nodeIdByPath = new Map(promoted.map((entry, index) => [
        entry.node.path, `node-${index + 1}`
    ]));

    const nodes = [];
    promoted.forEach((entry, index) => {
        const { node } = entry;
        const isRoot = node.path === '';
        const retains = retainedByAncestor(entry);

        if (node.path.length > MODEL_NODE_PATH_MAX_LENGTH) {
            warnings.push(
                `'${node.name || node.path}' is nested too deeply to address; it stays inside `
                + 'its parent object.'
            );
            return;
        }

        const components = buildVisualComponents(node, {
            asset,
            retainsSubtree: retains,
            index: index + 1,
            warnings
        });

        const localMatrix = isRoot && rootTransform
            ? localMatrixOf(rootTransform)
            : localMatrixOf(node.transform);

        if (!isRoot) components.unshift(attachmentComponent(index + 1, localMatrix));

        const name = node.name
            || (isRoot ? rootName : `${node.kind === 'empty' ? 'Empty' : 'Node'} ${index + 1}`);

        nodes.push({
            id: nodeIdByPath.get(node.path),
            type: MODEL_UNPACK_NODE_TYPE,
            parentNodeId: isRoot ? null : nodeIdByPath.get(node.parent) ?? null,
            transform: transformRecord(localMatrix, { origin: isRoot }),
            data: {
                name: isRoot ? rootName : name,
                components
            }
        });
    });

    for (const island of graph.islandRoots) {
        const node = byPath.get(island);
        if (!node) continue;
        warnings.push(
            `'${node.name || island}' stays whole: `
            + `${node.kind === 'empty' ? 'its contents are' : 'it is'} bound together by `
            + 'skinning, animation, or a mirrored transform.'
        );
    }

    const unresolvedClips = graph.clips.filter((clip) => clip.unresolvedTracks > 0);
    for (const clip of unresolvedClips) {
        warnings.push(
            `Clip '${clip.name}' has ${clip.unresolvedTracks} track(s) that name no node in `
            + 'this model; they will not play.'
        );
    }

    const unexportable = graph.materials.filter((material) => !material.exportable);
    if (unexportable.length) {
        warnings.push(
            `${unexportable.length} material(s) in this model cannot be written back to glTF.`
        );
    }

    return {
        definition: {
            version: 2,
            id: `model-unpack-${asset.hash.slice(0, 12)}-${now}`,
            name: rootName,
            type: MODEL_UNPACK_NODE_TYPE,
            createdAt: now,
            updatedAt: now,
            revision: 1,
            authorPublicKey,
            rootNodeId: 'node-1',
            nodes,
            internalReferences: [],
            externalReferences: [],
            externalTargets: [],
            excludedObjects: []
        },
        objectCount: nodes.length,
        warnings,
        blocked: null
    };
}
