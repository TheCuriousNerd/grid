// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';

/** Capture the imported rest rig before rotateVRM0 or any placement/animation.
 * VMC's bridge already reflects Unity Z (VRM0); VRM1 imports reflect X instead.
 * Normalized senders additionally need the avatar's original joint axes and
 * rest rotations, including non-humanoid parents. Never modify the live rig. */
export function createVRMTrackingPoseMapper(vrm) {
    const rest = new Map();
    vrm.scene.updateWorldMatrix(true, true);
    for (const name of Object.keys(vrm.humanoid.humanBones)) {
        const node = vrm.humanoid.getRawBoneNode(name);
        if (!node) continue;
        const parent = node.parent?.getWorldQuaternion(new THREE.Quaternion()) || new THREE.Quaternion();
        rest.set(name, { rotation: node.quaternion.clone(), inverseRotation: node.quaternion.clone().invert(), parent, inverse: parent.clone().invert() });
    }
    const modern = vrm.meta?.metaVersion !== '0';
    const mapper = (name, value, boneSpace = 'raw') => {
        const q = new THREE.Quaternion().fromArray(value);
        if (modern) { q.x *= -1; q.z *= -1; }
        const basis = rest.get(name);
        if (boneSpace === 'normalized' && basis) {
            q.multiply(basis.parent).premultiply(basis.inverse).multiply(basis.rotation);
        }
        return q.normalize().toArray();
    };
    // Network poses use one VRM1 normalized basis, independent of the sender's
    // VMC mode, original bone axes, or the viewer's primary/fallback avatar.
    mapper.toCanonical = (name, value) => {
        const q = new THREE.Quaternion().fromArray(value), basis = rest.get(name);
        if (basis) q.multiply(basis.inverseRotation).premultiply(basis.parent).multiply(basis.inverse);
        if (!modern) { q.x *= -1; q.z *= -1; }
        return q.normalize().toArray();
    };
    mapper.fromCanonical = (name, value) => {
        const q = new THREE.Quaternion().fromArray(value), basis = rest.get(name);
        if (!modern) { q.x *= -1; q.z *= -1; }
        if (basis) q.multiply(basis.parent).premultiply(basis.inverse).multiply(basis.rotation);
        return q.normalize().toArray();
    };
    return mapper;
}
