// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { getModelOrientationCorrection } from '../files/FileTypeSupport.js';
import { planModelUnpack } from './ModelUnpackPlan.js';

/**
 * Turn an object carrying a `model` component into the object graph that model
 * describes.
 *
 * This is the orchestration only: describing the asset, planning, building
 * placeable records, and swapping the object for the graph are each owned by
 * something else. Placement is the prefab path and the swap is one undo entry.
 */

/**
 * The transform the unpacked root has to carry so the model does not move or
 * change size the moment it is opened up.
 *
 * The Model component normalizes what it displays — it corrects the source up
 * axis, fits the longest dimension to `fitSize` (or applies the native-unit
 * multiplier), and re-centers the result — and it does all of that *inside* the
 * component, leaving the object's own transform alone. Unpacking removes the
 * component, so that normalization has to move onto the root object or the
 * model visibly jumps.
 *
 * It belongs on the root rather than baked into every child: a hundred child
 * transforms carrying a display fit factor would make every Blender round trip
 * drift in scale and origin.
 */
export function resolveUnpackRootTransform(graph, properties = {}, asset = {}) {
    const correction = getModelOrientationCorrection(
        asset.mimeType,
        asset.name,
        properties.modelUpAxis === 'legacy' ? undefined : properties.modelUpAxis
    );
    const rotation = new THREE.Euler(
        correction?.x || 0, correction?.y || 0, correction?.z || 0);

    const size = graph?.bounds?.size || { x: 0, y: 0, z: 0 };
    const maxDimension = Math.max(size.x, size.y, size.z);
    let scale = 1;
    if (properties.scaleMode === 'native') {
        const multiplier = Number(properties.scaleMultiplier);
        scale = Number.isFinite(multiplier) ? THREE.MathUtils.clamp(multiplier, 0.001, 1000) : 1;
    } else if (maxDimension > 0 && Number.isFinite(maxDimension)) {
        const fitSize = Number(properties.fitSize) || 1;
        scale = fitSize / maxDimension;
    }

    // Centering is a translation of the model inside its own root, so it is the
    // root's position offset rather than a change to any child.
    const center = graph?.bounds?.center || { x: 0, y: 0, z: 0 };
    const centered = properties.center !== false && !graph?.bounds?.empty;
    const offset = centered
        ? new THREE.Vector3(-center.x * scale, -center.y * scale, -center.z * scale)
            .applyEuler(rotation)
        : new THREE.Vector3();

    return {
        position: { x: offset.x, y: offset.y, z: offset.z },
        quaternion: (() => {
            const q = new THREE.Quaternion().setFromEuler(rotation);
            return { x: q.x, y: q.y, z: q.z, w: q.w };
        })(),
        scale: { x: scale, y: scale, z: scale }
    };
}

function findModelComponent(object) {
    return (object?.data?.components || []).find((component) =>
        component?.type === 'model' && component.enabled !== false && component.properties) || null;
}

/**
 * Plan an unpack for a live object without changing anything, so a caller can
 * show the object count and warnings before committing.
 */
export async function planUnpackForObject(grid, objectId, options = {}) {
    const entities = grid.modules.get('core.entities')?.api;
    const object = entities?.get?.(objectId);
    if (!object) throw new Error('That object is no longer in this space');

    const component = findModelComponent(object);
    const asset = component?.properties?.asset;
    if (!asset?.hash) throw new Error('That object has no model to unpack');

    const files = grid.modules.get('core.files')?.api;
    const blob = await files?.ensureBlob?.(object.id, asset);
    if (!blob) throw new Error('This model’s bytes are not available locally');

    const assets = grid.modules.get('core.assets')?.api;
    if (!assets?.describeModelAsset) throw new Error('Model inspection is unavailable');
    const graph = await assets.describeModelAsset(asset.hash, blob, {
        name: asset.name, mimeType: asset.mimeType
    });

    const rootTransform = resolveUnpackRootTransform(graph, component.properties, asset);
    const plan = planModelUnpack(graph, {
        asset,
        rootName: object.data?.name || asset.name || 'Model',
        maxDepth: Number.isFinite(Number(options.maxDepth))
            ? Number(options.maxDepth)
            : Infinity,
        rootTransform,
        now: 0
    });
    return { graph, plan, object, asset, rootTransform };
}

/**
 * Unpack a model object into the graph of objects it describes.
 *
 * Returns the spawned objects plus the warnings the plan raised, so a caller
 * can report what the model could not keep.
 */
export async function unpackModelObject(grid, objectId, options = {}) {
    const { graph, plan, object, rootTransform } = await planUnpackForObject(
        grid, objectId, options);
    if (plan.blocked) throw new Error(plan.blocked);

    const inventory = grid.modules.get('core.inventory')?.api;
    if (!inventory?.buildPrefabRecords) {
        throw new Error('This Grid build cannot place multi-object graphs');
    }
    // The prefab format forces a root node's own position to the origin, so the
    // centring the Model component applied has nowhere to live except the
    // placement position. Without this the graph lands on the model's own
    // origin rather than where the model was displayed, and a model whose
    // bounds sit away from that origin visibly jumps when it is unpacked.
    const built = await inventory.buildPrefabRecords(plan.definition, {
        x: object.position.x + rootTransform.position.x,
        y: object.position.y + rootTransform.position.y,
        z: object.position.z + rootTransform.position.z
    });
    const records = built?.records;
    if (!Array.isArray(records) || !records.length) {
        throw new Error('This model produced no placeable objects');
    }

    const ui = grid.modules.get('core.ui')?.api;
    if (!ui?.replaceEntityWithGraph) {
        throw new Error('This Grid build cannot replace an object with a graph');
    }
    const spawned = await ui.replaceEntityWithGraph(objectId, records, 'unpack model');
    return { spawned, warnings: plan.warnings, objectCount: plan.objectCount, graph };
}
