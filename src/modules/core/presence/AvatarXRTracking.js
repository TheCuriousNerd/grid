// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { solveTwoBoneIK } from '../assets/ModelBonePose.js';

const XR_POSE_TTL = 250;
const EMPTY = { bones: [], expressions: [] };

function normalizePose(value) {
    if (!value || !Array.isArray(value.position) || value.position.length !== 3
        || !value.position.every(n => Number.isFinite(n) && Math.abs(n) <= 1e6)
        || !Array.isArray(value.orientation) || value.orientation.length !== 4
        || !value.orientation.every(Number.isFinite)) return null;
    const rotation = new THREE.Quaternion().fromArray(value.orientation);
    if (rotation.lengthSq() < 1e-8) return null;
    return { position: [...value.position], orientation: rotation.normalize().toArray() };
}

export function normalizeXRAvatarTargets(value) {
    if (!value) return null;
    const head = normalizePose(value.head);
    if (!head) return null;
    return { head, left: normalizePose(value.left), right: normalizePose(value.right) };
}

/** Converts world-space headset/controller targets to raw avatar rotations.
 * Solving is temporary: restore the mixer before AvatarTracking applies its
 * normal strength, filters, body-group preferences and canonical sharing. */
export class AvatarXRTracking {
    constructor(group, bones, now = () => performance.now()) {
        this.group = group; this.bones = bones; this.now = now;
        this.targets = null; this.received = 0; this.owned = false;
        this.corrections = new Map();
        group.updateWorldMatrix(true, true);
        const head = bones.get('head');
        if (head) this.corrections.set('head', head.getWorldQuaternion(new THREE.Quaternion()));
        for (const side of ['left', 'right']) {
            const hand = bones.get(`${side}Hand`), lower = bones.get(`${side}LowerArm`);
            if (!hand || !lower) continue;
            const direction = hand.getWorldPosition(new THREE.Vector3()).sub(lower.getWorldPosition(new THREE.Vector3())).normalize();
            const correction = new THREE.Quaternion().setFromUnitVectors(direction, new THREE.Vector3(0, 0, -1));
            this.corrections.set(`${side}Hand`, correction.multiply(hand.getWorldQuaternion(new THREE.Quaternion())));
        }
    }

    receive(value) {
        if (value === null) { this.targets = null; return true; }
        const targets = normalizeXRAvatarTargets(value);
        if (!targets) return false;
        this.targets = targets; this.received = this.now(); return true;
    }

    get active() { return !!this.targets && this.now() - this.received <= XR_POSE_TTL; }

    sample(options) {
        if (!this.active || !options.enabled || !options.strength) {
            this.targets = null;
            if (!this.owned) return null;
            this.owned = false; return EMPTY;
        }
        this.owned = true;
        const originals = new Map(), output = new Map();
        const remember = node => { if (node && !originals.has(node)) originals.set(node, node.quaternion.clone()); };
        const orient = (name, target) => {
            const node = this.bones.get(name), correction = this.corrections.get(name);
            if (!node?.parent || !correction) return;
            remember(node);
            const parent = node.parent.getWorldQuaternion(new THREE.Quaternion()).invert();
            node.quaternion.copy(parent.multiply(new THREE.Quaternion().fromArray(target.orientation)).multiply(correction));
            node.updateMatrix(); output.set(name, node.quaternion.toArray());
        };
        try {
            this.group.updateWorldMatrix(true, true);
            if (options.head) orient('head', this.targets.head);
            for (const side of ['left', 'right']) {
                const target = this.targets[side];
                if (!target) continue;
                const upper = this.bones.get(`${side}UpperArm`), lower = this.bones.get(`${side}LowerArm`), hand = this.bones.get(`${side}Hand`);
                if (options.arms && upper?.parent && lower && hand) {
                    remember(upper); remember(lower);
                    // Resting elbows bend down and slightly out from the body.
                    const rootQ = this.group.parent?.getWorldQuaternion(new THREE.Quaternion()) || new THREE.Quaternion();
                    const pole = new THREE.Vector3(side === 'left' ? -0.35 : 0.35, -0.6, 0.2).applyQuaternion(rootQ)
                        .add(upper.getWorldPosition(new THREE.Vector3()));
                    try {
                        solveTwoBoneIK(upper, lower, hand, new THREE.Vector3().fromArray(target.position), pole);
                        output.set(`${side}UpperArm`, upper.quaternion.toArray());
                        output.set(`${side}LowerArm`, lower.quaternion.toArray());
                    } catch { /* incomplete/degenerate rigs still receive head/wrist rotation */ }
                }
                if (options.hands) orient(`${side}Hand`, target);
            }
            return { bones: [...output], expressions: [] };
        } finally {
            for (const [node, rotation] of originals) { node.quaternion.copy(rotation); node.updateMatrix(); }
            this.group.updateWorldMatrix(true, true);
        }
    }
}
