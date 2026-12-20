// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { unwrapMaterialSurfaceOriginal } from './baseVisualReplacement.js';

/**
 * Presentation helpers shared by the components that attach imported model
 * geometry to an object. Model attaches a whole asset; Model Node attaches one
 * addressed node of one. Both apply the same opacity/wireframe/side overrides
 * on top of authored materials, the same shadow flags, and the same invisible
 * hit proxy, and both must restore the exact authored material state on
 * teardown.
 */

export function finiteNumber(value, fallback, min = -Infinity, max = Infinity) {
    const numeric = value === null || (typeof value === 'string' && value.trim() === '')
        ? NaN
        : Number(value);
    return Number.isFinite(numeric)
        ? THREE.MathUtils.clamp(numeric, min, max)
        : fallback;
}

/**
 * Every distinct material under a model root, unwrapped past any temporary
 * Material / Surface clone so the authored material is what gets captured.
 */
export function modelMaterials(object) {
    const materials = [];
    object?.traverse?.((child) => {
        if (!child.isMesh || !child.material) return;
        materials.push(...(Array.isArray(child.material) ? child.material : [child.material])
            .map(unwrapMaterialSurfaceOriginal));
    });
    return [...new Set(materials.filter(Boolean))];
}

/**
 * Record the authored material state a component is about to override, so
 * teardown restores it exactly rather than to a guessed default.
 */
export function captureMaterialStates(model) {
    return modelMaterials(model).map((material) => ({
        material,
        opacity: material.opacity,
        transparent: material.transparent,
        depthWrite: material.depthWrite,
        side: material.side,
        wireframe: material.wireframe
    }));
}

export function applyMaterialSettings(states, properties = {}) {
    const opacity = finiteNumber(properties.opacity, 1, 0, 1);
    const wireframe = properties.wireframe === true;
    const doubleSided = properties.doubleSided === true;
    for (const state of states || []) {
        const { material } = state;
        if (!material) continue;
        const nextOpacity = state.opacity * opacity;
        material.opacity = nextOpacity;
        material.transparent = state.transparent || nextOpacity < 1;
        material.depthWrite = opacity < 1 ? false : state.depthWrite;
        material.side = doubleSided ? THREE.DoubleSide : state.side;
        if (state.wireframe !== undefined) {
            material.wireframe = wireframe ? true : state.wireframe;
        }
        material.needsUpdate = true;
    }
}

export function restoreMaterialStates(states) {
    for (const state of states || []) {
        const { material } = state;
        if (!material) continue;
        material.opacity = state.opacity;
        material.transparent = state.transparent;
        material.depthWrite = state.depthWrite;
        material.side = state.side;
        if (state.wireframe !== undefined) material.wireframe = state.wireframe;
        material.needsUpdate = true;
    }
}

export function applyShadowSettings(root, properties = {}) {
    if (!root) return;
    const castShadow = properties.castShadow !== false;
    const receiveShadow = properties.receiveShadow !== false;
    // The meshes belong to this runtime's leased clone, so the flags need no
    // restoration; disposal releases the whole clone.
    root.traverse((child) => {
        if (!child.isMesh) return;
        child.castShadow = castShadow;
        child.receiveShadow = receiveShadow;
    });
}

/**
 * An invisible box the size of the attached geometry. Imported meshes are
 * tagged with the host object's id so picking resolves to the Grid object, and
 * this proxy keeps thin or sparse geometry selectable.
 */
export function createModelHitProxy(bounds, { entityId, componentId }) {
    if (!bounds || bounds.isEmpty()) return null;
    const size = bounds.getSize(new THREE.Vector3());
    const hitProxy = new THREE.Mesh(
        new THREE.BoxGeometry(
            Math.max(size.x, 0.02),
            Math.max(size.y, 0.02),
            Math.max(size.z, 0.02)
        ),
        new THREE.MeshBasicMaterial({ visible: false })
    );
    hitProxy.position.copy(bounds.getCenter(new THREE.Vector3()));
    hitProxy.userData.entityId = entityId;
    hitProxy.userData.componentId = componentId;
    return hitProxy;
}

export function tagModelMeshes(root, { entityId, componentId }) {
    root?.traverse?.((child) => {
        if (!child.isMesh) return;
        child.userData.entityId = entityId;
        child.userData.componentId = componentId;
    });
}
