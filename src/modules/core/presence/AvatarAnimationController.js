// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';

// Grid's default travel speeds at the reference 1.7 m avatar height.
export const AVATAR_STRIDE_SPEED = Object.freeze({ walk: 6, run: 15, crouchWalk: 2.4 });
const airborne = mode => mode === 'jump';

/** Viewer-local transitions; the compact presence state remains compatible. */
export class AvatarAnimationController {
    constructor(mixer, actions, height = 1.7) {
        this.mixer = mixer; this.actions = actions; this.height = height;
        this.active = null; this.mode = null; this.previous = null; this.elapsed = 0;
    }
    update(delta, motion = 'idle', velocity = null, frequency = null, smoothing = 0.5) {
        const dt = Number.isFinite(delta) ? THREE.MathUtils.clamp(delta, 0, 0.1) : 0;
        const amount = Number.isFinite(smoothing) ? THREE.MathUtils.clamp(smoothing, 0, 1) : 0.5;
        // Turning smoothing off also cancels a fade already in flight.
        if (amount === 0) {
            for (const action of this.actions.values()) {
                if (action && action !== this.active) action.stop();
            }
            this.active?.stopFading().setEffectiveWeight(1);
        }
        const vertical = Number.isFinite(velocity?.y) ? velocity.y : 0;
        const speed = Number.isFinite(velocity?.x) && Number.isFinite(velocity?.z)
            ? Math.hypot(velocity.x, velocity.z) : null;
        let mode = motion;
        if (airborne(motion)) {
            if (!airborne(this.previous)) { this.elapsed = 0; this.mode = vertical > 0.1 ? 'takeoff' : 'fall'; }
            mode = vertical > 0.1 ? (this.mode === 'takeoff' && this.elapsed < 0.18 ? 'takeoff' : 'jump') : 'fall';
        } else if (airborne(this.previous) && ['idle', 'walk', 'run'].includes(motion)) {
            this.elapsed = 0; this.mode = 'land'; mode = 'land';
        } else if (this.mode === 'land' && this.elapsed < 0.22 && ['idle', 'walk', 'run'].includes(motion)) {
            mode = 'land';
        }
        if (!this.actions.get(mode)) mode = 'idle';
        const next = this.actions.get(mode);
        if (next !== this.active) {
            const old = this.active;
            const phase = old && ['walk', 'run', 'crouchWalk'].includes(this.mode) && ['walk', 'run', 'crouchWalk'].includes(mode)
                ? old.time / old.getClip().duration : 0;
            next?.reset().setEffectiveWeight(1).setEffectiveTimeScale(1);
            const transient = ['takeoff', 'land'].includes(mode);
            if (next) { next.setLoop(transient ? THREE.LoopOnce : THREE.LoopRepeat, Infinity); next.clampWhenFinished = transient; }
            if (next) next.time = (phase % 1) * next.getClip().duration;
            const fade = (transient ? 0.12 : 0.36) * amount;
            if (fade > 0) { next?.fadeIn(fade).play(); old?.fadeOut(fade); }
            else { old?.stop(); next?.stopFading().play(); }
            this.active = next; this.mode = mode; this.elapsed = 0;
        }
        if (next && AVATAR_STRIDE_SPEED[mode]) {
            const rate = Number.isFinite(frequency) && frequency > 0 ? frequency * next.getClip().duration : speed === null ? 1 : THREE.MathUtils.clamp(
                speed / (AVATAR_STRIDE_SPEED[mode] * this.height / 1.7), 0.15, 2.5);
            const response = amount > 0 ? 1 - Math.exp(-6 * dt / amount) : 1;
            next.setEffectiveTimeScale(THREE.MathUtils.lerp(next.getEffectiveTimeScale(), rate, response));
        }
        this.mixer.update(dt); this.elapsed += dt; this.previous = motion;
        return this.mode;
    }
}
