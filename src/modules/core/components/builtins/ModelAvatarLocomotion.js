// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { AvatarAnimationController } from '../../presence/AvatarAnimationController.js';
import { AvatarFootPlanting, createAvatarFootGroundSampler } from '../../presence/AvatarFootPlanting.js';
import { getModelAssetBounds, getModelAssetHumanoidBones } from '../../assets/ModelAssetLoader.js';
import { VRM_AVATAR_CLIPS } from '../../assets/VRMAvatarAnimations.js';

/** The player's gait controller and contact solver, attached to an ordinary
 * model component. Ground contacts can also constrain a selected emote. */
export class ModelAvatarLocomotion {
    constructor(context, source, mixer) {
        this.context = context; this.object = context.object; this.mixer = mixer;
        const root = this.object.mesh;
        this.sampler = createAvatarFootGroundSampler(context.grid);
        const bones = new Map(getModelAssetHumanoidBones(source).map(({ name, node }) => [name, node]));
        // Calibrate from the generated standing pose even if IK was enabled
        // midway through a crouched emote or a replicated animation arrived
        // before this component. Sampling never changes the live mixer phase.
        const saved = [...bones.values()].map(node => [node, node.position.clone(), node.quaternion.clone()]);
        const idle = source.animations.find(clip => clip.name === VRM_AVATAR_CLIPS.idle);
        const tracks = new Map((idle?.tracks || []).map(track => [track.name, track]));
        try {
            for (const node of bones.values()) for (const property of ['position', 'quaternion']) {
                const track = tracks.get(`${node.uuid}.${property}`);
                if (track) node[property].fromArray(track.createInterpolant().evaluate(0));
            }
            root.updateWorldMatrix(true, true);
            const bounds = getModelAssetBounds(source);
            this.height = Math.max(0.3, bounds.max.y - bounds.min.y);
            const origin = root.getWorldPosition(new THREE.Vector3());
            this.footOffset = root.worldToLocal(new THREE.Vector3(origin.x, bounds.min.y, origin.z));
            // A detached feet-level frame leaves the collision root intact.
            this.frame = new THREE.Object3D();
            this.frame.matrixAutoUpdate = false;
            this.scale = root.getWorldScale(new THREE.Vector3());
            this._syncFrame();
            this.planting = new AvatarFootPlanting(this.frame, bones, this.sampler, this.height);
        } finally {
            for (const [node, position, rotation] of saved) { node.position.copy(position); node.quaternion.copy(rotation); }
            root.updateWorldMatrix(true, true);
        }
        this.source = source;
        this.bindMixer(mixer);
        this.previous = this.frame.getWorldPosition(new THREE.Vector3());
        this.velocity = new THREE.Vector3();
        this.grounded = false;
    }

    bindMixer(mixer) {
        this.mixer = mixer;
        const actions = new Map(Object.entries(VRM_AVATAR_CLIPS).map(([key, name]) => {
            const source = this.source;
            const clip = source.animations.find(item => item.name === name);
            return [key, clip ? mixer.clipAction(clip) : null];
        }));
        this.animation = new AvatarAnimationController(mixer, actions, this.height);
    }

    _syncFrame() {
        this.object.mesh.updateWorldMatrix(true, false);
        this.frame.matrix.copy(this.object.mesh.matrixWorld).multiply(new THREE.Matrix4().makeTranslation(...this.footOffset.toArray()));
        this.frame.updateWorldMatrix(false, false);
    }

    restore() { this.planting.restore(); }

    sample(delta) {
        this._syncFrame();
        const dt = THREE.MathUtils.clamp(delta, 0.001, 0.1);
        const point = this.frame.getWorldPosition(new THREE.Vector3());
        const displacement = point.clone().sub(this.previous);
        const teleported = displacement.length() > Math.max(0.5, this.height);
        this.velocity.copy(teleported ? new THREE.Vector3() : displacement.divideScalar(dt));
        if (teleported) this.planting.reset('teleported');
        this.previous.copy(point);
        const hit = this.sampler(point, point, this.height);
        this.grounded = !!hit && Math.abs(point.y - hit.point.y) < this.height * 0.05 && Math.abs(this.velocity.y) < 0.5;
        return this.context.grid.modules.get('core.presence')?.api?.getTrackingSettings?.() || {};
    }

    update(delta, fallbackClip, action, footPlanting = true) {
        const options = this.sample(delta);
        const speed = Math.hypot(this.velocity.x, this.velocity.z);
        const footEnabled = footPlanting && options.footPlanting !== false;
        const mode = !this.grounded && Math.abs(this.velocity.y) > 0.1 ? 'jump'
            : speed > 0.08 ? speed > 7 * this.height / 1.7 ? 'run' : 'walk'
                : fallbackClip === VRM_AVATAR_CLIPS.thinking ? 'thinking' : 'idle';
        // A replay, dependency reload or new baseline may replace the active
        // action. Adopt its phase before the shared controller transitions it.
        if (action !== this.animation.active) {
            this.animation.active = action;
            this.animation.mode = Object.entries(VRM_AVATAR_CLIPS).find(([, name]) => name === action?.getClip().name)?.[0] || null;
        }
        this.mixer.timeScale = 1;
        this.animation.update(delta, mode, this.velocity,
            footEnabled && this.grounded && speed > 0.08 ? this.planting.cadence(speed, mode) : null,
            options.locomotionSmoothing ?? 0.5);
        this.applyFeet(delta, this.animation.active, footEnabled);
        return this.animation.active;
    }

    applyFeet(delta, action, enabled = true) {
        const mode = Object.entries(VRM_AVATAR_CLIPS).find(([, name]) => name === action?.getClip().name)?.[0];
        const duration = action?.getClip().duration || 1;
        // Selected emotes retain their upper-body/hip animation while the
        // ground solver holds a standing support pose. Disable the component
        // setting for intentional free-leg/root-height animation.
        const footMode = ['walk', 'run', 'crouch', 'crouchWalk', 'jump', 'takeoff', 'fall', 'fly'].includes(mode) ? mode : 'idle';
        this.planting.update(delta, { enabled, grounded: this.grounded, motion: footMode,
            velocity: this.velocity, phase: (action?.time || 0) / duration,
            frequency: (action?.getEffectiveTimeScale() || 1) * this.mixer.timeScale / duration });
    }

    status() {
        return { mode: this.animation.mode, speed: Math.hypot(this.velocity.x, this.velocity.z), grounded: this.grounded,
            cadence: (this.animation.active?.getEffectiveTimeScale() || 1) / (this.animation.active?.getClip().duration || 1),
            footPlanting: this.planting.getStatus() };
    }

    dispose() { this.restore(); this.planting.reset('released'); }
}
