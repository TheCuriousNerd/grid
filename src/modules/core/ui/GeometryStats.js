// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import {
    gaussianSplatCount,
    isGaussianSplatModel
} from '../assets/GaussianSplatSupport.js';

// A walk of a world object's Three.js graph that answers "how much geometry is
// this?" for the Properties window. Deliberately not a renderer statistic: it
// counts what the user authored or imported, so the numbers stay comparable to
// what a modelling tool reports for the same asset.

// Nodes visited before the walk gives up. A model past this size is already
// beyond what the preview limits admit, and the Info tab must not stall the
// frame it is built in.
export const GEOMETRY_STATS_NODE_BUDGET = 20000;

/**
 * Interaction and chrome objects that live on an entity's mesh but are not
 * part of the object: the floating name tag, the in-world media bar, and the
 * selection outline. Counting them would report a cube as 14 triangles.
 */
function isChromeObject(object) {
    if (object.isSprite === true) return true;
    if (object.type === 'SelectionBoxHelper') return true;
    return typeof object.userData?.mediaAction === 'string';
}

function materialsOf(object) {
    const material = object.material;
    if (!material) return [];
    return (Array.isArray(material) ? material : [material]).filter(Boolean);
}

// Invisible-material meshes are picking proxies (a model preview puts a box
// over its bounds so thin geometry stays clickable). They draw nothing.
function isPickProxy(materials) {
    return materials.length > 0 && materials.every((material) => material.visible === false);
}

function drawnElementRange(geometry) {
    const available = geometry.index
        ? geometry.index.count
        : (geometry.attributes?.position?.count || 0);
    const requestedStart = Number(geometry.drawRange?.start);
    const start = Math.min(available, Math.max(0,
        Number.isFinite(requestedStart) ? Math.trunc(requestedStart) : 0));
    // drawRange defaults to Infinity, so a finite count is an authored limit.
    const requestedCount = Number(geometry.drawRange?.count);
    const count = Number.isFinite(requestedCount)
        ? Math.min(available - start, Math.max(0, Math.trunc(requestedCount)))
        : available - start;
    return { start, count };
}

function triangleCount(object, geometry) {
    if (!object.isMesh || !geometry) return 0;
    return Math.floor(drawnElementRange(geometry).count / 3);
}

function vertexCount(geometry) {
    const available = geometry.attributes?.position?.count || 0;
    if (!available) return 0;
    const drawn = drawnElementRange(geometry).count;
    // Indexed meshes retain their authored vertex count for a full draw, but
    // a bounded range cannot reference more vertices than the indices it draws.
    return geometry.index ? Math.min(available, drawn) : drawn;
}

function collectTextures(material, into) {
    for (const value of Object.values(material)) {
        if (value?.isTexture) into.add(value);
    }
    // ShaderMaterial keeps its maps one level down, in uniform values.
    const uniforms = material.uniforms;
    if (!uniforms || typeof uniforms !== 'object') return;
    for (const uniform of Object.values(uniforms)) {
        if (uniform?.value?.isTexture) into.add(uniform.value);
    }
}

/**
 * Rough GPU footprint of one texture. Uncompressed images are counted at four
 * bytes a pixel plus a third for the mip chain; compressed formats report the
 * bytes they actually ship.
 */
export function estimateTextureBytes(texture) {
    if (!texture) return 0;
    if (texture.isCompressedTexture) {
        let bytes = 0;
        for (const level of texture.mipmaps || []) bytes += level?.data?.byteLength || 0;
        return bytes;
    }
    const image = texture.image;
    if (!image) return 0;
    // A cube texture holds six faces in one image array.
    const faces = Array.isArray(image) ? image : [image];
    let bytes = 0;
    for (const face of faces) {
        const width = Number(face?.width) || 0;
        const height = Number(face?.height) || 0;
        bytes += width * height * 4;
    }
    return texture.generateMipmaps === false ? bytes : Math.round((bytes * 4) / 3);
}

function expandBounds(target, scratch, object, geometry) {
    // BufferAttribute updates do not invalidate a cached bounding box. These
    // are live stats, so refresh it before reading either the geometry or an
    // InstancedMesh bound derived from it.
    if (geometry.attributes?.position) geometry.computeBoundingBox?.();
    if (object.isInstancedMesh) {
        object.computeBoundingBox?.();
        if (!object.boundingBox) return;
        scratch.copy(object.boundingBox);
    } else {
        if (!geometry.attributes?.position) return;
        if (!geometry.boundingBox) return;
        scratch.copy(geometry.boundingBox);
    }
    if (scratch.isEmpty()) return;
    scratch.applyMatrix4(object.matrixWorld);
    target.union(scratch);
}

/**
 * Walk `root` and summarize its renderable geometry.
 *
 * Hidden descendants are skipped — a model preview keeps its placeholder icon
 * parented and merely invisible once the real model arrives — while the root's
 * own visibility is ignored, so an object the user hid still reports what it
 * is made of.
 *
 * @param {THREE.Object3D|null} root
 * @returns {{
 *   objects: number, meshes: number, triangles: number, vertices: number, splats: number,
 *   instancedCopies: number, geometries: number, materials: number,
 *   textures: number, textureBytes: number, bones: number,
 *   morphTargets: number, skinnedMeshes: number,
 *   size: {x: number, y: number, z: number}|null, truncated: boolean
 * }}
 */
export function collectGeometryStats(root, { nodeBudget = GEOMETRY_STATS_NODE_BUDGET } = {}) {
    const stats = {
        objects: 0,
        meshes: 0,
        triangles: 0,
        vertices: 0,
        splats: 0,
        instancedCopies: 0,
        geometries: 0,
        materials: 0,
        textures: 0,
        textureBytes: 0,
        bones: 0,
        morphTargets: 0,
        skinnedMeshes: 0,
        size: null,
        truncated: false
    };
    if (!root) return stats;

    // World matrices decide the reported bounds; entities in the scene are
    // already current, but a freshly built graph may not be.
    root.updateWorldMatrix?.(false, true);

    const geometries = new Set();
    const materials = new Set();
    const textures = new Set();
    const skeletons = new Set();
    const bounds = new THREE.Box3();
    const scratch = new THREE.Box3();

    let visited = 0;
    const stack = [root];
    while (stack.length) {
        const object = stack.pop();
        if (!object) continue;
        if (++visited > nodeBudget) {
            stats.truncated = true;
            break;
        }
        if (object !== root && (object.visible === false || isChromeObject(object))) continue;

        const gaussianSplat = isGaussianSplatModel(object);
        if (gaussianSplat) {
            stats.objects++;
            stats.splats += gaussianSplatCount(object);
            const localBounds = object.getBoundingBox?.(false)?.clone?.();
            if (localBounds && !localBounds.isEmpty()) {
                localBounds.applyMatrix4(object.matrixWorld);
                bounds.union(localBounds);
            }
        }

        const geometry = object.geometry;
        // Spark's SplatMesh presents itself as an ordinary Three.js mesh with
        // renderer-owned geometry. Its quads are an implementation detail,
        // not authored mesh triangles/vertices/materials, so count it only in
        // the Gaussian block above while still visiting any child nodes.
        const drawable = !gaussianSplat
            && geometry
            && (object.isMesh || object.isLine || object.isPoints);
        const objectMaterials = drawable ? materialsOf(object) : [];
        if (drawable && !isPickProxy(objectMaterials)) {
            const copies = object.isInstancedMesh
                ? Math.max(0, Math.trunc(object.count) || 0)
                : 1;
            stats.objects++;
            if (object.isMesh) stats.meshes++;
            if (copies > 1) stats.instancedCopies += copies - 1;
            stats.triangles += triangleCount(object, geometry) * copies;
            stats.vertices += vertexCount(geometry) * copies;
            stats.morphTargets += geometry.morphAttributes?.position?.length || 0;
            geometries.add(geometry);
            for (const material of objectMaterials) {
                if (materials.has(material)) continue;
                materials.add(material);
                collectTextures(material, textures);
            }
            if (object.isSkinnedMesh) {
                stats.skinnedMeshes++;
                if (object.skeleton) skeletons.add(object.skeleton);
            }
            expandBounds(bounds, scratch, object, geometry);
        }

        const children = object.children;
        if (Array.isArray(children)) {
            for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
        }
    }

    for (const skeleton of skeletons) stats.bones += skeleton.bones?.length || 0;
    for (const texture of textures) stats.textureBytes += estimateTextureBytes(texture);
    stats.geometries = geometries.size;
    stats.materials = materials.size;
    stats.textures = textures.size;
    if (!bounds.isEmpty()) {
        const size = bounds.getSize(new THREE.Vector3());
        stats.size = { x: size.x, y: size.y, z: size.z };
    }
    return stats;
}

export function hasGeometryStats(stats) {
    return Boolean(stats && (stats.objects > 0 || stats.splats > 0));
}

export function formatGeometryCount(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.round(number).toLocaleString() : '0';
}

/** Compact byte size for estimates, where the exact count would be noise. */
export function formatApproximateBytes(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value <= 0) return null;
    if (value < 1024) return `${Math.round(value)} bytes`;
    const units = ['KB', 'MB', 'GB'];
    let scaled = value;
    let unit = -1;
    do {
        scaled /= 1024;
        unit++;
    } while (scaled >= 1024 && unit < units.length - 1);
    return `${scaled >= 100 ? Math.round(scaled) : +scaled.toFixed(1)} ${units[unit]}`;
}

/** World-space extent, in metres — Grid's physics uses 1 unit = 1 m. */
export function formatWorldSize(size) {
    if (!size) return null;
    const axis = (value) => {
        const number = Number(value) || 0;
        return number >= 100 ? Math.round(number).toString() : +number.toFixed(2);
    };
    return `${axis(size.x)} × ${axis(size.y)} × ${axis(size.z)} m`;
}
