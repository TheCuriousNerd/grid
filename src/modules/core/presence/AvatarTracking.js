import * as THREE from 'three';
import { normalizeVMCFrame, VMC_STALE_MS } from '../../../../shared/vmc.js';
import { avatarTrackingBoneGroup, normalizeAvatarTracking } from '../../../../shared/avatar-tracking.js';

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

function advanceTarget(targets, name, target, delta, now, influence) {
    const fresh = target.active && now - target.received <= VMC_STALE_MS;
    target.weight = THREE.MathUtils.damp(target.weight, fresh ? influence : 0, 20, delta);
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
        this.options = normalizeAvatarTracking();
    }
    setOptions(options) { this.options = normalizeAvatarTracking(options); }
    receive(frame) {
        const normalized = normalizeVMCFrame(frame);
        if (!normalized) return false;
        const now = this.now();
        receiveTargets(this.rotationTargets, normalized.bones, now);
        const expressions = new Map();
        for (const [name, value] of normalized.expressions) {
            // Prefer exact names. Some senders lowercase ARKit channels; use
            // an unambiguous case-insensitive match only as a fallback.
            const exact = this.expressions?.getExpression(name);
            const matches = exact?.expressionName === name ? [exact]
                : (this.expressions?.expressions || []).filter(expression => expression.expressionName.toLowerCase() === name.toLowerCase());
            if (matches.length === 1) expressions.set(matches[0].expressionName, value);
        }
        receiveTargets(this.expressionTargets, expressions, now);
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
        const options = this.options;
        const smoothing = options.smoothing > 0 ? 1 - Math.exp(-dt / options.smoothing) : 1;
        const influence = group => options.enabled && options[group] ? options.strength : 0;
        for (const [name, target] of this.rotationTargets) {
            if (!advanceTarget(this.rotationTargets, name, target, dt, now, influence(avatarTrackingBoneGroup(name)))) continue;
            const node = this.bones.get(name);
            if (!node) continue;
            const base = node.quaternion.clone(); this.base.set(node, base);
            const incoming = new THREE.Quaternion().fromArray(target.value);
            target.filtered ||= incoming.clone();
            target.filtered.slerp(incoming, smoothing);
            node.quaternion.slerp(target.filtered, target.weight);
        }
        for (const [name, target] of this.expressionTargets) {
            if (!advanceTarget(this.expressionTargets, name, target, dt, now, influence('face'))) continue;
            if (!this.expressions?.getExpression(name)) continue;
            const base = this.expressions.getValue(name) ?? 0; this.expressionBase.set(name, base);
            target.filtered = THREE.MathUtils.lerp(target.filtered ?? target.value, target.value, smoothing);
            this.expressions.setValue(name, THREE.MathUtils.lerp(base, target.filtered, target.weight));
        }
    }
}
