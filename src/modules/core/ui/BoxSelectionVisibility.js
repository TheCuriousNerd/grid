// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { setLayerAwareRaycasterFromCamera } from '../scene/CameraDirector.js';

function rendered(material) {
    return material?.visible && material.colorWrite && (!material.transparent || material.opacity > 0);
}

// Build once on release. Only designated selection surfaces block selection.
// Use entity meshes, never selection helpers or a model's invisible pick proxy.
export function boxSelectionVisibility(entities, camera) {
    const roots = new Map(entities.filter(e => e.mesh).map(e => [e.mesh, e]));
    const owners = new Map();
    const blockers = [];
    const targets = new Map();
    camera.updateWorldMatrix(true, false);
    for (const [root, entity] of roots) {
        let parent = root.parent;
        while (parent && parent.visible) parent = parent.parent;
        if (parent || !root.visible) continue;
        root.updateWorldMatrix(true, true);
        if (!root.isMesh) targets.set(entity, []);
        root.traverseVisible(mesh => {
            if (!mesh.isMesh || !mesh.layers.test(camera.layers) || owners.has(mesh)) return;
            // Untagged component effects aren't part of a mesh's pick shape.
            if (mesh !== root && !roots.has(mesh) && !mesh.userData.entityId && root.isMesh) return;
            if (Array.isArray(mesh.material) ? !mesh.material.some(rendered) : !rendered(mesh.material)) return;
            let owner = mesh;
            while (!roots.has(owner)) owner = owner.parent;
            owners.set(mesh, roots.get(owner));
            if (roots.get(owner).data?.selectionSurface === true) blockers.push(mesh);
        });
    }

    for (const [mesh, entity] of owners) {
        if (!targets.has(entity)) targets.set(entity, []);
        targets.get(entity).push(mesh);
    }

    const ray = new THREE.Raycaster();
    const hits = [];
    const point = new THREE.Vector3();
    function seesTarget(ndc, entity, meshes, allowPivot) {
        setLayerAwareRaycasterFromCamera(ray, ndc, camera);
        hits.length = 0;
        ray.intersectObjects(blockers, false, hits);
        if (allowPivot && hits.length === 0) return true;
        // Merge only this candidate with blockers. Overlapping ordinary
        // parts remain selectable together regardless of their depth.
        if (entity.data?.selectionSurface !== true) ray.intersectObjects(meshes, false, hits);
        for (const hit of hits) {
            const materials = hit.object.material;
            const material = Array.isArray(materials) ? materials[hit.face?.materialIndex] : materials;
            if (!rendered(material)) continue;
            const own = owners.get(hit.object) === entity;
            if (!own && (material.wireframe || (material.transparent && material.opacity < 1))) continue;
            const depth = point.copy(hit.point).project(camera).z;
            if (depth < -1 || depth > 1) continue;
            return own || (allowPivot && depth > ndc.z);
        }
        return allowPivot;
    }

    return (entity, center) => {
        const meshes = targets.get(entity);
        if (!meshes) return false;
        // Hollow shapes and transform-only groups may have an empty pivot.
        if (!blockers.length || seesTarget(center, entity, meshes, true)) return true;

        // For a covered pivot, require an actual exposed surface hit. Sample
        // projected bounds only as a fallback, never to expand the marquee.
        const bounds = new THREE.Box3();
        const projected = new THREE.Box3();
        const matrix = new THREE.Matrix4();
        for (const mesh of meshes) {
            const source = mesh.isInstancedMesh || mesh.isSkinnedMesh ? mesh : mesh.geometry;
            if (!source.boundingBox) source.computeBoundingBox();
            matrix.multiplyMatrices(camera.matrixWorldInverse, mesh.matrixWorld);
            projected.copy(source.boundingBox).applyMatrix4(matrix);
            if (projected.min.z > -camera.near) continue;
            projected.max.z = Math.min(projected.max.z, -camera.near);
            bounds.union(projected.applyMatrix4(camera.projectionMatrix));
        }
        if (bounds.isEmpty()) return false;
        const sample = new THREE.Vector3();
        for (const x of [0.5, 0.05, 0.95]) {
            for (const y of [0.5, 0.05, 0.95]) {
                sample.set(THREE.MathUtils.lerp(bounds.min.x, bounds.max.x, x),
                    THREE.MathUtils.lerp(bounds.min.y, bounds.max.y, y), 0);
                if (Math.abs(sample.x) > 1 || Math.abs(sample.y) > 1) continue;
                if (seesTarget(sample, entity, meshes, false)) return true;
            }
        }
        return false;
    };
}
