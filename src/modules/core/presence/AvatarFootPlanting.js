// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { solveTwoBoneIK } from '../assets/ModelBonePose.js';

const UP = new THREE.Vector3(0, 1, 0);
const DOWN = new THREE.Vector3(0, -1, 0);
const finitePoint = point => point && ['x', 'y', 'z'].every(key => Number.isFinite(point[key]));
const vector = point => new THREE.Vector3(point.x, point.y, point.z);

/** Only real, visible, walkable physics surfaces can support a foot. */
export function createAvatarFootGroundSampler(grid) {
    const results = [];
    const api = () => grid.modules.get('core.physics')?.api;
    const frame = id => {
        let proxy;
        try { proxy = api()?.getProxy?.(id); } catch { return null; } // Dependency teardown can precede its registry removal.
        if (!proxy?.enabled || proxy.trigger || proxy.metadata?.walkable === false || !finitePoint(proxy.position)) return null;
        const q = proxy.rotation;
        if (!q || ![q.x, q.y, q.z, q.w].every(Number.isFinite)) return null;
        return new THREE.Matrix4().compose(vector(proxy.position), new THREE.Quaternion(q.x, q.y, q.z, q.w).normalize(), new THREE.Vector3(1, 1, 1));
    };
    const sample = (point, root, height) => {
        if (!api()?.raycast || !finitePoint(point) || !finitePoint(root)) return null;
        let hits;
        try {
            hits = api().raycast({
                origin: { x: point.x, y: root.y + height * 0.3, z: point.z }, direction: DOWN,
                maxDistance: height * 0.65, maxResults: 4, triggers: 'exclude',
                predicate: metadata => metadata?.walkable !== false
            }, results);
        } catch { return null; }
        const hit = hits?.find(hit => finitePoint(hit.point) && finitePoint(hit.normal)
            && hit.normal.y >= Math.cos(THREE.MathUtils.degToRad(50))
            && Math.abs(hit.point.y - root.y) <= height * 0.3);
        if (!hit) return null;
        const support = frame(hit.proxyId);
        return support ? { point: vector(hit.point), normal: vector(hit.normal).normalize(), id: hit.proxyId, frame: support } : null;
    };
    sample.supportFrame = frame;
    sample.environment = () => ({ layer: grid.modules.get('core.spaces')?.api?.getActiveLayer?.(), query: grid.modules.get('core.physics')?.query });
    return sample;
}

/** Per-lease, world-space contacts. Never moves the player/collision root. */
export class AvatarFootPlanting {
    constructor(root, bones, sampleGround, height = 1.7) {
        this.root = root; this.bones = bones; this.sampleGround = sampleGround; this.height = height;
        this.hips = bones.get('hips'); this.base = new Map(); this.legs = [];
        this.previous = null; this.rotation = null; this.environment = null;
        root.updateWorldMatrix(true, true);
        const rotation = root.getWorldQuaternion(new THREE.Quaternion());
        for (const side of ['left', 'right']) {
            const upper = bones.get(side + 'UpperLeg'), knee = bones.get(side + 'LowerLeg'), foot = bones.get(side + 'Foot');
            if (!upper || !knee || !foot) continue;
            const a = upper.getWorldPosition(new THREE.Vector3()), b = knee.getWorldPosition(new THREE.Vector3()), c = foot.getWorldPosition(new THREE.Vector3());
            if (a.distanceTo(b) < 1e-5 || b.distanceTo(c) < 1e-5) continue;
            this.legs.push({ side, upper, knee, foot,
                rest: root.worldToLocal(c.clone()), upperRest: root.worldToLocal(a.clone()),
                rotation: rotation.clone().invert().multiply(foot.getWorldQuaternion(new THREE.Quaternion())),
                toes: bones.get(side + 'Toes'), toeRotation: bones.get(side + 'Toes')?.quaternion.clone(),
                anchor: null, contact: null, blocked: false, swing: null, settle: null, last: null, error: 0 });
        }
        this.pelvisOffset = 0;
        this.movingWeight = 0;
        this.status = { active: false, reason: 'waiting', feet: [], pelvisOffset: 0 };
    }
    remember(node) {
        if (!this.base.has(node)) this.base.set(node, { position: node.position.clone(), rotation: node.quaternion.clone() });
    }
    restore() {
        for (const [node, base] of this.base) {
            node.position.copy(base.position); node.quaternion.copy(base.rotation); node.updateMatrix();
        }
        this.base.clear();
    }
    reset(reason = 'released') {
        for (const leg of this.legs) { leg.anchor = null; leg.swing = null; leg.settle = null; leg.last = null; leg.contact = null; leg.blocked = false; }
        this.previous = null; this.rotation = null; this.environment = null;
        this.pelvisOffset = 0;
        this.movingWeight = 0;
        this.status = { active: false, reason, feet: [], pelvisOffset: 0 };
    }
    cadence(speed, motion = 'walk') {
        const running = motion === 'run';
        return THREE.MathUtils.clamp(speed / (this.height * (running ? 3.5 : 2.1)), running ? 1.3 : 0.7, running ? 2.4 : 1.8);
    }
    getStatus() {
        return { ...this.status, feet: this.status.feet.map(foot => ({ ...foot, target: foot.target ? { ...foot.target } : null })) };
    }
    standingRotation(leg, hit, rotation) {
        return new THREE.Quaternion().setFromUnitVectors(UP, hit.normal).multiply(rotation).multiply(leg.rotation);
    }
    anchor(leg, hit, ankleHeight, rotation) {
        const inverse = hit.frame.clone().invert();
        const supportRotation = new THREE.Quaternion().setFromRotationMatrix(hit.frame);
        leg.anchor = { id: hit.id, point: hit.point.clone().applyMatrix4(inverse),
            ankle: hit.point.clone().addScaledVector(hit.normal, ankleHeight).applyMatrix4(inverse),
            rotation: supportRotation.invert().multiply(this.standingRotation(leg, hit, rotation)) };
    }
    contactPose(leg, root) {
        if (!leg.anchor) return null;
        const frame = this.sampleGround.supportFrame?.(leg.anchor.id);
        const ground = frame ? leg.anchor.point.clone().applyMatrix4(frame) : null;
        const hit = ground ? this.sampleGround(ground, root, this.height) : null;
        if (!hit || hit.id !== leg.anchor.id || hit.point.distanceTo(ground) > this.height * 0.04) {
            leg.anchor = null; return null;
        }
        return { point: leg.anchor.ankle.clone().applyMatrix4(frame),
            rotation: new THREE.Quaternion().setFromRotationMatrix(frame).multiply(leg.anchor.rotation) };
    }
    update(delta, { enabled, grounded, motion, velocity, phase = 0, frequency = 1 } = {}) {
        if (!enabled || !grounded || !['idle', 'walk', 'run', 'crouch', 'crouchWalk'].includes(motion) || !this.hips || this.legs.length !== 2) {
            this.reset(!enabled ? 'disabled-or-tracked-legs' : !grounded ? 'airborne' : 'no-grounded-gait'); return;
        }
        const dt = Number.isFinite(delta) ? THREE.MathUtils.clamp(delta, 0, 0.1) : 0;
        if (!dt) return;
        const root = this.root.getWorldPosition(new THREE.Vector3());
        const rotation = this.root.getWorldQuaternion(new THREE.Quaternion());
        const speed = Number.isFinite(velocity?.x) && Number.isFinite(velocity?.z) ? Math.hypot(velocity.x, velocity.z) : 0;
        const moving = ['walk', 'run', 'crouchWalk'].includes(motion) && speed > 0.08;
        const direction = moving ? new THREE.Vector3(velocity.x, 0, velocity.z).normalize() : new THREE.Vector3();
        const environment = this.sampleGround.environment?.();
        if ((this.previous && this.previous.distanceTo(root) > Math.max(this.height * 0.65, speed * dt * 3 + 0.1))
            || (this.rotation && this.rotation.angleTo(rotation) > 0.65)
            || (this.environment && (environment?.layer !== this.environment.layer || environment?.query !== this.environment.query))) this.reset('root-or-ground-changed');
        const previousRoot = this.previous?.clone();
        this.previous = root.clone(); this.rotation = rotation.clone(); this.environment = environment;
        const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(rotation);
        const right = new THREE.Vector3(1, 0, 0).applyQuaternion(rotation);
        // The controller can stand slightly above its collider. Preserve that
        // clearance instead of pulling both ankles down and bending the knees.
        const rootGround = this.sampleGround(root, root, this.height);
        const clearance = rootGround ? THREE.MathUtils.clamp(root.y - rootGround.point.y, 0, this.height * 0.03) : 0;
        this.movingWeight = THREE.MathUtils.damp(this.movingWeight, moving ? 1 : 0, 12, dt);
        const maxDrop = this.height * (0.025 + 0.02 * this.movingWeight);
        let settling = this.legs.find(leg => leg.settle);
        if (moving) { for (const leg of this.legs) leg.settle = null; settling = null; }
        const plans = [];
        for (const leg of this.legs) {
            const a = leg.upper.getWorldPosition(new THREE.Vector3()), b = leg.knee.getWorldPosition(new THREE.Vector3()), c = leg.foot.getWorldPosition(new THREE.Vector3());
            const length = a.distanceTo(b) + b.distanceTo(c);
            const neutral = leg.rest.clone().applyMatrix4(this.root.matrixWorld);
            const ankleHeight = THREE.MathUtils.clamp(neutral.y - root.y, this.height * 0.015, this.height * 0.15) + clearance;
            const restHip = leg.upperRest.clone().applyMatrix4(this.root.matrixWorld);
            const vertical = Math.max(0, restHip.y - (root.y - clearance + ankleHeight) - this.height * 0.045);
            const horizontalReach = Math.sqrt(Math.max(0, (length * 0.985) ** 2 - vertical ** 2));
            const hz = Math.max(0.1, frequency);
            const maxDuty = motion === 'run' ? 0.42 : 0.62;
            const span = Math.min(length * 0.34, horizontalReach * 0.85, speed * maxDuty / (2 * hz));
            const duty = moving ? THREE.MathUtils.clamp(2 * span * hz / speed, 0.03, maxDuty) : 1;
            const p = ((phase + (leg.side === 'right' ? 0.5 : 0)) % 1 + 1) % 1;
            const contact = !moving || p < duty;
            if (contact && leg.contact !== true) leg.blocked = false;
            let target = null, desiredRotation = null, swingFlex = 0;
            if (!moving) {
                leg.swing = null; leg.blocked = false;
                const hit = this.sampleGround(neutral, root, this.height);
                const held = this.contactPose(leg, root);
                if (hit) {
                    const destination = hit.point.clone().addScaledVector(hit.normal, ankleHeight);
                    const standing = this.standingRotation(leg, hit, rotation);
                    const current = held || leg.last;
                    const needsStep = current && (current.point.distanceTo(destination) > this.height * 0.03
                        || current.rotation.angleTo(standing) > 0.22);
                    // Close a stopped stride one foot at a time. Retaining the
                    // last walking anchors forever leaves a split/squatting pose.
                    if (needsStep && !settling) {
                        leg.settle = { point: current.point.clone(), rotation: current.rotation.clone(), time: 0 };
                        leg.anchor = null; settling = leg;
                    }
                    if (leg.settle) {
                        leg.settle.time += dt;
                        const u = Math.min(1, leg.settle.time / 0.24), ease = u * u * (3 - 2 * u);
                        target = leg.settle.point.clone().lerp(destination, ease);
                        target.y += this.height * 0.018 * Math.sin(Math.PI * u);
                        desiredRotation = leg.settle.rotation.clone().slerp(standing, ease);
                        if (u === 1) { this.anchor(leg, hit, ankleHeight, rotation); leg.settle = null; settling = null; }
                    } else if (needsStep && !held) {
                        // The other foot is finishing its step. Keep this one
                        // where the walk left it until its turn; projecting an
                        // airborne ankle straight onto the floor makes a snap.
                        target = current.point.clone(); desiredRotation = current.rotation.clone();
                    } else {
                        if (!held) {
                            const support = needsStep ? this.sampleGround(current.point, root, this.height) : hit;
                            if (support) this.anchor(leg, support, ankleHeight, rotation);
                        }
                        const pose = this.contactPose(leg, root);
                        if (pose) { target = pose.point; desiredRotation = pose.rotation; }
                    }
                } else { leg.anchor = null; leg.settle = null; }
            } else {
                const u = THREE.MathUtils.clamp((p - duty) / (1 - duty), 0, 1);
                swingFlex = Math.sin(Math.PI * u) ** 2 * this.movingWeight;
                // Plan in the moving root frame, never interpolate a foot at
                // rest toward a several-metres-ahead prediction halfway through
                // a swing. That startup case produced unreachable, straight legs.
                const ease = u * u * (3 - 2 * u);
                const offset = contact ? span - speed * p / hz : THREE.MathUtils.lerp(-span, span, ease);
                const stride = neutral.clone().addScaledVector(direction, offset);
                const hit = this.sampleGround(stride, root, this.height);
                if (hit) {
                    target = hit.point.clone().addScaledVector(hit.normal, ankleHeight);
                    target.y += this.height * (motion === 'run' ? 0.105 : 0.065) * Math.sin(Math.PI * u) ** 2 * this.movingWeight ** 2;
                    const standing = this.standingRotation(leg, hit, rotation);
                    desiredRotation = standing;
                    const roll = 0.28 * Math.sin(2 * Math.PI * u) * Math.sin(Math.PI * u);
                    desiredRotation.premultiply(new THREE.Quaternion().setFromAxisAngle(right, roll));
                    if (contact) {
                        leg.swing = null;
                        if (!leg.anchor && !leg.blocked) this.anchor(leg, hit, ankleHeight, rotation);
                        const pose = this.contactPose(leg, root);
                        if (pose) { target = pose.point; desiredRotation = pose.rotation; }
                        else leg.blocked = true;
                    } else {
                        leg.anchor = null;
                        if (leg.contact !== false || !leg.swing) {
                            const start = leg.last?.point.clone() || c.clone();
                            // Lift from the prior root-relative pose. Holding
                            // last frame's world point for another frame after
                            // support ended forced the knee straight at toe-off.
                            if (leg.last && previousRoot) start.add(root).sub(previousRoot);
                            leg.swing = { offset: start.sub(target), start: u };
                        }
                        const remaining = THREE.MathUtils.clamp((u - leg.swing.start) / Math.max(0.001, 1 - leg.swing.start), 0, 1);
                        target.addScaledVector(leg.swing.offset, (1 - remaining) ** 3);
                    }
                } else leg.anchor = null;
            }
            leg.contact = contact;
            plans.push({ leg, a, length, target, desiredRotation, swingFlex, span, ankleHeight });
        }
        // Anticipate the stride's reach while moving, then recover promptly.
        // Flat standing keeps its authored hip height.
        let needed = this.height * 0.012 * this.movingWeight;
        for (const { leg, a, length, target, span, ankleHeight } of plans) if (target && (moving || leg.anchor)) {
            // Anticipate the next contact through the entire stride. Waiting
            // until touchdown dropped the pelvis abruptly twice per cycle.
            const horizontal = moving ? span ** 2 : (a.x - target.x) ** 2 + (a.z - target.z) ** 2;
            const reach = THREE.MathUtils.lerp(0.999, 0.985, this.movingWeight);
            const vertical = Math.sqrt(Math.max(0, (length * reach) ** 2 - horizontal));
            const floor = moving ? root.y - clearance + ankleHeight : target.y;
            needed = Math.max(needed, a.y - floor - vertical);
        }
        const desiredDrop = Math.min(maxDrop, Math.max(0, needed));
        this.pelvisOffset = plans.some(plan => plan.target)
            ? moving ? THREE.MathUtils.damp(this.pelvisOffset, desiredDrop, 20, dt)
                : Math.min(maxDrop, Math.max(0, needed, this.pelvisOffset * Math.exp(-16 * dt))) : 0;
        if (this.pelvisOffset > 1e-6) {
            this.remember(this.hips);
            const pelvis = this.hips.getWorldPosition(new THREE.Vector3()); pelvis.y -= this.pelvisOffset;
            this.hips.position.copy(this.hips.parent.worldToLocal(pelvis)); this.hips.updateMatrix();
        }
        const feet = [];
        let solved = false;
        for (const plan of plans) {
            const { leg, length, desiredRotation, swingFlex } = plan;
            let { target } = plan;
            const a = leg.upper.getWorldPosition(new THREE.Vector3());
            if (leg.anchor && target?.distanceTo(a) > length * 0.9995) {
                leg.anchor = null; leg.blocked = moving;
                if (!moving) target = null;
            }
            if (target) {
                // A swing must retain a soft knee even on extreme avatar
                // proportions or sudden direction/speed changes. Clamp the
                // target before solving, rather than asking IK to hyperextend.
                if (moving && !leg.anchor) {
                    if (leg.last && previousRoot) {
                        const previous = leg.last.point.clone().sub(previousRoot).add(root);
                        target = previous.add(target.clone().sub(previous).clampLength(0, this.height * dt * 2.5));
                    }
                    target = target.clone().sub(a).clampLength(0, length * (0.999 - 0.014 * swingFlex)).add(a);
                }
                solved = true;
                for (const node of [leg.upper, leg.knee, leg.foot]) this.remember(node);
                const pole = a.clone().addScaledVector(forward, length).addScaledVector(UP, length * 0.1);
                const result = solveTwoBoneIK(leg.upper, leg.knee, leg.foot, target, pole);
                leg.foot.parent.updateWorldMatrix(true, false);
                const parentRotation = leg.foot.parent.getWorldQuaternion(new THREE.Quaternion());
                leg.foot.quaternion.copy(parentRotation.invert().multiply(desiredRotation)); leg.foot.updateMatrix();
                if (leg.toes) { this.remember(leg.toes); leg.toes.quaternion.copy(leg.toeRotation); leg.toes.updateMatrix(); }
                leg.error = result.error;
                if (leg.anchor && result.error > this.height * 0.015) { leg.anchor = null; leg.blocked = moving; }
            }
            leg.last = { point: leg.foot.getWorldPosition(new THREE.Vector3()), rotation: leg.foot.getWorldQuaternion(new THREE.Quaternion()) };
            feet.push({ side: leg.side, planted: !!leg.anchor, error: target ? leg.error : 0,
                target: leg.anchor && target ? { x: target.x, y: target.y, z: target.z } : null });
        }
        if (!solved) {
            const original = this.base.get(this.hips);
            if (original) { this.hips.position.copy(original.position); this.hips.updateMatrix(); this.base.delete(this.hips); }
            this.pelvisOffset = 0;
        }
        this.status = { active: solved, reason: feet.some(foot => foot.planted) ? 'planted' : 'stepping-or-no-support', feet, pelvisOffset: this.pelvisOffset };
    }
}
