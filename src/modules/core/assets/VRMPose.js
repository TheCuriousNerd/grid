import * as THREE from 'three';

// Authored rotations use VRM1's +Z-facing normalized T-pose. VRM0 retains
// opposite X/Z bone axes even after rotateVRM0 turns the model root.
export function vrmNormalizedRotation(vrm, x, y, z) {
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(x, y, z));
    if (vrm.meta?.metaVersion === '0') { q.x *= -1; q.z *= -1; }
    return q.toArray();
}
