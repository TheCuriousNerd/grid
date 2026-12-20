// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { PhysicsWorld } from '../physics/PhysicsWorld.js';

const radians = values => values.map(THREE.MathUtils.degToRad);
const range = (axis, swing, twist, neutral = new THREE.Quaternion()) => ({
    axis, swing: swing.map(([component, lower, upper]) => [component, ...radians([lower, upper])]),
    twist: radians(twist), neutral, inverseNeutral: neutral.clone().invert()
});

// Gameplay envelopes in the normalized humanoid's neutral frame. Limits stop
// hyperextension/twisting; there is no motor pulling a valid joint back to rest.
const RANGES = {
    spine: range('y', [['x', -25, 45], ['z', -25, 25]], [-35, 35]),
    head: range('y', [['x', -35, 50], ['z', -25, 25]], [-65, 65])
};
for (const [side, sign] of [['left', 1], ['right', -1]]) {
    RANGES[`${side}UpperArm`] = range('y', [['x', -145, 45], ['z', sign > 0 ? -15 : -120, sign > 0 ? 120 : 15]], [-70, 70],
        new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), -sign * Math.PI / 2));
    RANGES[`${side}Hand`] = range('x', [['y', -25, 25], ['z', -65, 65]], [-45, 45]);
    RANGES[`${side}UpperLeg`] = range('y', [['x', -120, 25], ['z', sign > 0 ? -20 : -65, sign > 0 ? 65 : 20]],
        sign > 0 ? [-35, 75] : [-75, 35]);
    RANGES[`${side}Foot`] = range('y', [['x', -45, 60], ['z', -20, 20]], [-20, 20]);
}

const scratch = () => ({ deviation: new THREE.Quaternion(), twist: new THREE.Quaternion(),
    swing: new THREE.Quaternion(), vector: new THREE.Vector3() });

// Swing/twist decomposition avoids Euler singularities and bounds twist even
// when the limb is bent. An asymmetric elliptical cone prevents combining the
// maximum bend and maximum sideways swing into an excessive diagonal fold.
export function clampRagdollJointRotation(name, rotation, target = new THREE.Quaternion(), work = scratch()) {
    const limits = RANGES[name];
    if (!limits) return target.copy(rotation);
    const { deviation, twist, swing, vector } = work;
    deviation.copy(rotation).multiply(limits.inverseNeutral).normalize();
    if (deviation.w < 0) deviation.set(-deviation.x, -deviation.y, -deviation.z, -deviation.w);
    twist.set(0, 0, 0, deviation.w); twist[limits.axis] = deviation[limits.axis];
    if (twist.lengthSq() < 1e-12) twist.identity();
    else twist.normalize();
    const angle = 2 * Math.atan2(twist[limits.axis], twist.w);
    swing.copy(twist).invert().premultiply(deviation).normalize();
    if (swing.w < 0) swing.set(-swing.x, -swing.y, -swing.z, -swing.w);
    const sine = Math.hypot(swing.x, swing.y, swing.z);
    vector.set(swing.x, swing.y, swing.z).multiplyScalar(sine > 1e-9 ? 2 * Math.atan2(sine, swing.w) / sine : 0);
    vector[limits.axis] = 0;
    let cone = 0;
    for (const [component, lower, upper] of limits.swing) {
        const extent = vector[component] < 0 ? -lower : upper;
        cone += (vector[component] / extent) ** 2;
    }
    if (cone <= 1 && angle >= limits.twist[0] && angle <= limits.twist[1]) return target.copy(rotation);
    if (cone > 1) vector.multiplyScalar(1 / Math.sqrt(cone));
    const bend = vector.length();
    swing.set(vector.x, vector.y, vector.z, 0);
    if (bend > 1e-9) {
        const factor = Math.sin(bend / 2) / bend;
        swing.set(vector.x * factor, vector.y * factor, vector.z * factor, Math.cos(bend / 2));
    } else swing.identity();
    const turn = THREE.MathUtils.clamp(angle, ...limits.twist) / 2;
    twist.set(0, 0, 0, Math.cos(turn)); twist[limits.axis] = Math.sin(turn);
    return target.copy(swing).multiply(twist).multiply(limits.neutral).normalize();
}

/** Only the avatar's private world uses anatomical limits. Ordinary authored
 * scene joints retain PhysicsWorld's existing ball/hinge contracts. */
export class VRMRagdollWorld extends PhysicsWorld {
    constructor(options) {
        super(options);
        this.rangeWork = scratch();
        this.rangeParent = new THREE.Quaternion();
        this.rangeRelative = new THREE.Quaternion();
        this.rangeTarget = new THREE.Quaternion();
        this.rangeCorrection = new THREE.Quaternion();
        this.rangeAxis = new THREE.Vector3();
        this.rangeVelocity = new THREE.Vector3();
        this.rangeInertiaAxis = new THREE.Vector3();
        this.rangeBeforeA = new THREE.Quaternion();
        this.rangeBeforeB = new THREE.Quaternion();
        this.energyPositions = new Map();
        this.energyVector = new THREE.Vector3();
        this.energyRotation = new THREE.Quaternion();
    }

    step(delta) {
        const kinetic = body => {
            const spin = this.energyVector.copy(body.angularVelocity).applyQuaternion(this.energyRotation.copy(body.rotation).invert());
            return (body.mass * body.velocity.lengthSq()
                + spin.x ** 2 * body.inertiaLocal.x + spin.y ** 2 * body.inertiaLocal.y + spin.z ** 2 * body.inertiaLocal.z) / 2;
        };
        let before = 0, mass = 0, surfaceSpeed = 0, surfaceLift = 0;
        for (const body of this.bodies.values()) {
            if (body.type === 'dynamic') {
                before += kinetic(body); mass += body.mass;
                let position = this.energyPositions.get(body.id);
                if (!position) this.energyPositions.set(body.id, position = new THREE.Vector3());
                position.copy(body.position);
            } else if (body.type === 'kinematic') {
                const velocity = this.energyVector.copy(body.velocity);
                let spin = body.angularVelocity.length();
                if (body.kinematicTarget) {
                    velocity.subVectors(body.kinematicTarget.position, body.position).divideScalar(delta);
                    spin = body.rotation.angleTo(body.kinematicTarget.rotation) / delta;
                }
                surfaceSpeed = Math.max(surfaceSpeed, velocity.length() + spin * 2);
                surfaceLift = Math.max(surfaceLift, -velocity.dot(this.gravity));
            }
        }
        const result = super.step(delta);
        let after = 0, gravityWork = 0;
        for (const body of this.bodies.values()) if (body.type === 'dynamic') {
            after += kinetic(body);
            gravityWork += body.mass * this.energyVector.subVectors(body.position, this.energyPositions.get(body.id)).dot(this.gravity);
        }
        // Passive joint stops must dissipate impact energy. Interleaved contact
        // and angle projections can otherwise manufacture a bounce. Preserve
        // gravity work and allow actual moving surfaces to supply momentum.
        const available = Math.max(0, Math.max(before, mass * surfaceSpeed ** 2 / 2) + gravityWork + mass * surfaceLift * delta);
        if (after > available + 1e-6) {
            const factor = Math.sqrt(available / after);
            for (const body of this.bodies.values()) if (body.type === 'dynamic') {
                body.velocity.multiplyScalar(factor); body.angularVelocity.multiplyScalar(factor);
            }
        }
        return result;
    }

    _solveJointPositions(joint, h, rigidOnly = false) {
        super._solveJointPositions(joint, h, rigidOnly);
        const frame = joint.humanoidFrame;
        // Creation-time stabilization must preserve the captured visible pose.
        if (!frame || rigidOnly) return;
        const a = this.bodies.get(joint.bodyA), b = this.bodies.get(joint.bodyB);
        if (!a?.enabled || !b?.enabled) return;
        const parent = this.rangeParent.copy(a.rotation).multiply(frame.parent);
        const relative = this.rangeRelative.copy(parent).invert().multiply(b.rotation).multiply(frame.child);
        const target = clampRagdollJointRotation(joint.id, relative, this.rangeTarget, this.rangeWork);
        if (relative.angleTo(target) < 1e-6) return;
        const correction = this.rangeCorrection.copy(parent).multiply(target).multiply(frame.inverseChild)
            .multiply(this.rangeRelative.copy(b.rotation).invert()).normalize();
        if (correction.w < 0) correction.set(-correction.x, -correction.y, -correction.z, -correction.w);
        const sine = Math.hypot(correction.x, correction.y, correction.z);
        if (sine < 1e-9) return;
        const axis = this.rangeAxis.set(correction.x, correction.y, correction.z).multiplyScalar(1 / sine);
        this.rangeBeforeA.copy(a.rotation).invert(); this.rangeBeforeB.copy(b.rotation).invert();
        this._solveAxisRotation(a, b, axis, 2 * Math.atan2(sine, correction.w));
        // Split position correction from angular momentum. The velocity pass
        // absorbs outward motion at the stop; correcting penetration must not
        // inject a fresh spin that kicks the chain off a supporting surface.
        a.previousRotation.premultiply(this.rangeBeforeA.premultiply(a.rotation));
        b.previousRotation.premultiply(this.rangeBeforeB.premultiply(b.rotation));
    }

    _solveJointVelocities(joint, h) {
        super._solveJointVelocities(joint, h);
        const frame = joint.humanoidFrame;
        if (!frame) return;
        const a = this.bodies.get(joint.bodyA), b = this.bodies.get(joint.bodyB);
        if (!a?.enabled || !b?.enabled) return;
        const parent = this.rangeParent.copy(a.rotation).multiply(frame.parent);
        const relative = this.rangeRelative.copy(parent).invert().multiply(b.rotation).multiply(frame.child);
        const velocity = this.rangeVelocity.subVectors(b.angularVelocity, a.angularVelocity);
        const speed = velocity.length();
        if (speed < 1e-9) return;
        const turn = this.rangeCorrection.setFromAxisAngle(this.rangeAxis.copy(velocity).divideScalar(speed), speed * h);
        // Predict in the parent's anatomical frame, then discard only angular
        // velocity travelling out through a stop. Inward/free motion survives.
        turn.premultiply(this.rangeTarget.copy(parent).invert()).multiply(parent);
        relative.premultiply(turn).normalize();
        const target = clampRagdollJointRotation(joint.id, relative, this.rangeTarget, this.rangeWork);
        if (relative.angleTo(target) < 1e-6) return;
        const correction = this.rangeCorrection.copy(target).multiply(relative.invert());
        if (correction.w < 0) correction.set(-correction.x, -correction.y, -correction.z, -correction.w);
        const axis = this.rangeAxis.set(correction.x, correction.y, correction.z).normalize().applyQuaternion(parent);
        const outward = velocity.dot(axis);
        if (outward >= 0) return;
        const weight = body => {
            const local = this.rangeInertiaAxis.copy(axis).applyQuaternion(this.rangeRelative.copy(body.rotation).invert());
            return local.x ** 2 * body.inverseInertiaLocal.x + local.y ** 2 * body.inverseInertiaLocal.y + local.z ** 2 * body.inverseInertiaLocal.z;
        };
        const wA = weight(a), wB = weight(b), total = wA + wB;
        if (total < 1e-9) return;
        a.angularVelocity.addScaledVector(axis, outward * wA / total);
        b.angularVelocity.addScaledVector(axis, -outward * wB / total);
    }
}
