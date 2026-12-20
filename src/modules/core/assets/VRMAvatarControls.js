// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { normalizeAvatarPhysics } from '../../../../shared/avatar-emotes.js';
import { avatarTrackingBoneGroup } from '../../../../shared/avatar-tracking.js';

/** A temporary normalized pose layer above locomotion/tracking. Raw bones
 * remain owned by Grid; the humanoid bridge is used only for retargeting. */
export class VRMEmoteLayer {
    constructor(vrm) {
        this.vrm = vrm;
        this.nodes = Object.keys(vrm.humanoid.humanBones).map(name => ({ name,
            node: vrm.humanoid.getRawBoneNode(name), position: new THREE.Vector3(), rotation: new THREE.Quaternion() }));
        this.base = new Map(); this.expressionBase = new Map();
        this.filtered = new Map(); this.face = new Map(); this.weight = 0; this.bodyWeight = 0;
    }
    restore() {
        for (const [node, base] of this.base) { node.quaternion.copy(base.rotation); node.position.copy(base.position); }
        for (const [name, value] of this.expressionBase) this.vrm.expressionManager?.setValue(name, value);
        this.base.clear(); this.expressionBase.clear();
    }
    apply(frame, delta, remote = false) {
        const dt = THREE.MathUtils.clamp(Number.isFinite(delta) ? delta : 0, 0, 0.1);
        // A local scene ragdoll already owns a stable fixed-step pose. Blending
        // it with the standing gait moves the mesh through its collision shapes.
        const physical = !remote && frame?.emote?.id === 'ragdoll';
        this.weight = physical ? frame.weight : THREE.MathUtils.damp(this.weight, frame?.weight || 0, 20, dt);
        this.bodyWeight = physical ? (frame.body === 'full' ? frame.weight : 0)
            : THREE.MathUtils.damp(this.bodyWeight, frame?.body === 'full' ? frame.weight : 0, 20, dt);
        if (!frame && this.weight < 0.001) { this.filtered.clear(); this.face.clear(); this.hipsWeight = 0; return; }
        const { humanoid, expressionManager, meta } = this.vrm;
        const pose = {}, targets = new Set(), smoothing = physical ? 1 : 1 - Math.exp(-(remote ? 18 : 60) * dt);
        const incoming = new Map(frame?.bones || []);
        const faceWeight = frame?.weight ? frame.weight * (frame.faceWeight ?? 1) : 0;
        for (const [name, rotation] of incoming) {
            const q = new THREE.Quaternion().fromArray(rotation);
            if (meta.metaVersion === '0') { q.x *= -1; q.z *= -1; }
            const previous = this.filtered.get(name) || { q: q.clone(), weight: 0 }; previous.q.slerp(q, smoothing);
            this.filtered.set(name, previous);
        }
        for (const [name, target] of this.filtered) {
            const weight = avatarTrackingBoneGroup(name) === 'face' ? faceWeight : frame?.weight || 0;
            target.weight = physical && incoming.has(name) ? weight : THREE.MathUtils.damp(target.weight, incoming.has(name) ? weight : 0, 20, dt);
            if (target.weight < 0.001) { this.filtered.delete(name); continue; }
            pose[name] = { rotation: target.q.toArray() }; targets.add(name);
        }
        if (frame?.hips) this.hips = frame.hips;
        this.hipsWeight = physical && frame.hips ? frame.weight : THREE.MathUtils.damp(this.hipsWeight || 0, frame?.hips ? frame.weight : 0, 20, dt);
        if (this.hips && this.hipsWeight >= 0.001) {
            pose.hips ||= {};
            pose.hips.position = this.hips.map(n => n * humanoid.normalizedRestPose.hips.position[1]);
            if (meta.metaVersion === '0') { pose.hips.position[0] *= -1; pose.hips.position[2] *= -1; }
            targets.add('hips');
        }
        const normalized = humanoid.getNormalizedPose(), autoUpdate = humanoid.autoUpdateHumanBones;
        for (const item of this.nodes) { item.rotation.copy(item.node.quaternion); item.position.copy(item.node.position); }
        try {
            humanoid.resetNormalizedPose(); humanoid.setNormalizedPose(pose);
            humanoid.autoUpdateHumanBones = true; humanoid.update();
            for (const item of this.nodes) {
                const { node, name, rotation, position } = item;
                if (targets.has(name)) {
                    this.base.set(node, { rotation: rotation.clone(), position: position.clone() });
                    const goal = node.quaternion.clone();
                    node.quaternion.copy(rotation).slerp(goal, this.filtered.get(name)?.weight || 0);
                    if (name === 'hips' && this.hipsWeight >= 0.001) node.position.lerpVectors(position, node.position, this.hipsWeight);
                    else node.position.copy(position);
                } else { node.quaternion.copy(rotation); node.position.copy(position); }
            }
        } finally { humanoid.setNormalizedPose(normalized); humanoid.autoUpdateHumanBones = autoUpdate; }
        const face = new Map(frame?.expressions || []);
        for (const [name, value] of face) this.face.set(name, { value, weight: this.face.get(name)?.weight || 0 });
        for (const [name, target] of this.face) {
            target.weight = THREE.MathUtils.damp(target.weight, face.has(name) ? faceWeight : 0, 20, dt);
            if (target.weight < 0.001) { this.face.delete(name); continue; }
            if (!expressionManager?.getExpression(name)) continue;
            const base = expressionManager.getValue(name) || 0; this.expressionBase.set(name, base);
            expressionManager.setValue(name, THREE.MathUtils.lerp(base, target.value, target.weight));
        }
    }
    get fullBody() { return this.bodyWeight >= 0.001; }
}

export class VRMAvatarPhysics {
    constructor(vrm) {
        this.vrm = vrm; this.manager = vrm.springBoneManager;
        this.original = [...(this.manager?.joints || [])].map(joint => ({ joint,
            stiffness: joint.settings.stiffness, gravity: joint.settings.gravityPower,
            damping: joint.settings.dragForce, colliders: joint.colliderGroups }));
        this.key = ''; this.options = normalizeAvatarPhysics();
    }
    set(value) {
        const options = normalizeAvatarPhysics(value), key = JSON.stringify(options);
        if (key === this.key) return;
        this.key = key; this.options = options;
        for (const original of this.original) {
            original.joint.settings.stiffness = original.stiffness * options.stiffness;
            original.joint.settings.gravityPower = original.gravity * options.gravity;
            original.joint.settings.dragForce = Math.min(1, original.damping * options.damping);
            original.joint.colliderGroups = options.collisions ? original.colliders : [];
        }
        this.manager?.reset();
        this.vrm.springBoneManager = options.enabled ? this.manager : undefined;
    }
    reset() { this.manager?.reset(); }
    status() { return { ...this.options, joints: this.original.length,
        colliders: new Set(this.original.flatMap(item => item.colliders.flatMap(group => group.colliders))).size }; }
    dispose() {
        for (const original of this.original) {
            Object.assign(original.joint.settings, { stiffness: original.stiffness, gravityPower: original.gravity, dragForce: original.damping });
            original.joint.colliderGroups = original.colliders;
        }
        this.vrm.springBoneManager = this.manager;
    }
}
