import * as THREE from 'three';
import { normalizeVMCFrame, VMC_STALE_MS } from '../../../../shared/vmc.js';

// The mixer owns the base; tracking replaces received raw joint rotations;
// owner-authored FK/IK layers afterwards, then VRM constraints/springs run.
export class AvatarTracking {
    constructor(bones, expressions = null, now = () => performance.now()) {
        this.bones = bones; this.expressions = expressions; this.now = now;
        this.base = new Map(); this.expressionBase = new Map(); this.weight = 0; this.frame = null;
    }
    receive(frame) {
        const normalized = normalizeVMCFrame(frame);
        if (!normalized) return false;
        this.frame = normalized; this.received = this.now(); return true;
    }
    restore() {
        for (const [node, value] of this.base) node.quaternion.copy(value);
        for (const [name, value] of this.expressionBase) this.expressions?.setValue(name, value);
        this.base.clear(); this.expressionBase.clear();
    }
    apply(delta) {
        const fresh = this.frame && this.now() - this.received <= VMC_STALE_MS;
        const dt = Number.isFinite(delta) ? THREE.MathUtils.clamp(delta, 0, 0.1) : 0;
        this.weight = THREE.MathUtils.damp(this.weight, fresh ? 1 : 0, 20, dt);
        if (!this.frame || this.weight < 0.001) return;
        for (const [name, rotation] of this.frame.bones) {
            const node = this.bones.get(name);
            if (!node) continue;
            const base = node.quaternion.clone(); this.base.set(node, base);
            node.quaternion.slerp(new THREE.Quaternion().fromArray(rotation), this.weight);
        }
        for (const [name, value] of this.frame.expressions) {
            if (!this.expressions?.getExpression(name)) continue;
            const base = this.expressions.getValue(name) ?? 0; this.expressionBase.set(name, base);
            this.expressions.setValue(name, THREE.MathUtils.lerp(base, value, this.weight));
        }
    }
}
