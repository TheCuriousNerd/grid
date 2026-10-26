import * as THREE from 'three';
import { normalizeVMCFrame, VMC_STALE_MS } from '../../../../shared/vmc.js';

function receiveTargets(targets, values, now) {
    // Receiver frames are complete snapshots. Omission ends ownership of that
    // target, but retain its last value and weight until the blend settles.
    for (const target of targets.values()) target.active = false;
    for (const [name, value] of values) {
        const target = targets.get(name) || { weight: 0 };
        Object.assign(target, { value, received: now, active: true });
        targets.set(name, target);
    }
}

function advanceTarget(targets, name, target, delta, now) {
    const fresh = target.active && now - target.received <= VMC_STALE_MS;
    target.weight = THREE.MathUtils.damp(target.weight, fresh ? 1 : 0, 20, delta);
    if (!fresh && target.weight < 0.001) targets.delete(name);
    return target.weight >= 0.001;
}

// The mixer owns the base; tracking replaces received raw joint rotations;
// owner-authored FK/IK layers afterwards, then VRM constraints/springs run.
export class AvatarTracking {
    constructor(bones, expressions = null, now = () => performance.now()) {
        this.bones = bones; this.expressions = expressions; this.now = now;
        this.base = new Map(); this.expressionBase = new Map();
        this.rotationTargets = new Map(); this.expressionTargets = new Map();
    }
    receive(frame) {
        const normalized = normalizeVMCFrame(frame);
        if (!normalized) return false;
        const now = this.now();
        receiveTargets(this.rotationTargets, normalized.bones, now);
        receiveTargets(this.expressionTargets, normalized.expressions, now);
        return true;
    }
    restore() {
        for (const [node, value] of this.base) node.quaternion.copy(value);
        for (const [name, value] of this.expressionBase) this.expressions?.setValue(name, value);
        this.base.clear(); this.expressionBase.clear();
    }
    apply(delta) {
        const now = this.now();
        const dt = Number.isFinite(delta) ? THREE.MathUtils.clamp(delta, 0, 0.1) : 0;
        for (const [name, target] of this.rotationTargets) {
            if (!advanceTarget(this.rotationTargets, name, target, dt, now)) continue;
            const node = this.bones.get(name);
            if (!node) continue;
            const base = node.quaternion.clone(); this.base.set(node, base);
            node.quaternion.slerp(new THREE.Quaternion().fromArray(target.value), target.weight);
        }
        for (const [name, target] of this.expressionTargets) {
            if (!advanceTarget(this.expressionTargets, name, target, dt, now)) continue;
            if (!this.expressions?.getExpression(name)) continue;
            const base = this.expressions.getValue(name) ?? 0; this.expressionBase.set(name, base);
            this.expressions.setValue(name, THREE.MathUtils.lerp(base, target.value, target.weight));
        }
    }
}
