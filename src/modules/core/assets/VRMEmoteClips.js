// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { BUILTIN_EMOTES } from '../../../../shared/avatar-emotes.js';
import { postureEmoteClip } from './VRMPostureEmotes.js';
import { createRagdollEmote } from './VRMRagdollEmote.js';

// Canonical poses shared by player emotes and baked Model Animation clips,
// including AI Dev avatars. Thinking is fitted to the individual VRM rig.
export function builtinEmoteClip(id) {
    const entry = BUILTIN_EMOTES.find(item => item.id === id);
    // Thinking uses the avatar's arm lengths and head position, through the
    // same solver as its existing Thinking animation.
    if (!entry || id === 'think') return null;
    if (id === 'sit') return postureEmoteClip(id, entry.duration);
    if (id === 'ragdoll') return createRagdollEmote(entry.duration);
    const q = (x = 0, y = 0, z = 0, order = 'XYZ') => new THREE.Quaternion().setFromEuler(new THREE.Euler(x, y, z, order)).toArray();
    return { duration: entry.duration, sample(time, body, options = {}) {
        const t = THREE.MathUtils.clamp(time / entry.duration, 0, 1), phase = t * Math.PI * 4;
        const envelope = Math.sin(t * Math.PI) ** 2, bones = [], expressions = [];
        const bone = (name, x, y, z, order) => bones.push([name, q(x, y, z, order)]);
        if (id === 'wave') {
            const sway = Math.sin(t * Math.PI * 10);
            // Elbow below shoulder, forearm upright beside the face. Twist
            // around the forearm AFTER flexing, so the palm faces +Z rather
            // than sideways; wrist yaw then waves in the plane of the palm.
            bone('rightUpperArm', 0, 0.12, 0.45);
            bone('rightLowerArm', -Math.PI / 2, 0, -2.02 + 0.07 * sway, 'ZYX');
            bone('rightHand', 0.02, 0.26 * sway, 0.03);
            for (const finger of ['Index', 'Middle', 'Ring', 'Little']) {
                for (const joint of ['Proximal', 'Intermediate', 'Distal']) bone(`right${finger}${joint}`, 0, 0, 0);
            }
            for (const joint of ['Metacarpal', 'Proximal', 'Distal']) bone(`rightThumb${joint}`, 0, 0, 0);
            expressions.push(['happy', 0.35]);
        } else if (id === 'nod') {
            const pitch = (0.34 * Math.sin(phase) + 0.06) * envelope;
            bone('neck', pitch * 0.15, 0, 0); bone('head', pitch * 0.85, 0, 0);
        } else if (id === 'shake') {
            const yaw = 0.46 * Math.sin(phase) * envelope;
            bone('neck', 0, 0.07 * Math.sin(phase - 0.22) * envelope, 0);
            bone('head', 0.018 * (1 - Math.cos(phase)) * envelope, yaw, 0.025 * Math.sin(phase - 0.4) * envelope);
        } else if (id === 'bow') {
            const depth = Number.isFinite(options.bowDepth) ? THREE.MathUtils.clamp(options.bowDepth, 0, 90) : 25;
            const ramp = THREE.MathUtils.clamp(t < 0.45 ? t / 0.35 : (1 - t) / 0.45, 0, 1);
            const bend = ramp ** 3 * (ramp * (ramp * 6 - 15) + 10);
            const angle = THREE.MathUtils.degToRad(depth) * bend;
            // Hinge at the base of the torso, leaving pelvis, legs and the
            // locomotion/planting owners intact, including upper-body mode.
            bone('spine', angle, 0, 0);
            // Keep the arms beside the torso throughout the hinge. Countering
            // the spine angle makes them hang toward the floor during a bow.
            // Own shoulders and wrists too so tracking cannot turn this into
            // a reach while the emote owns the arms.
            bone('leftShoulder', 0, 0, 0);
            bone('rightShoulder', 0, 0, 0);
            bone('leftUpperArm', 0, -0.08, -1.34);
            bone('rightUpperArm', 0, 0.06, 1.30);
            bone('leftLowerArm', 0, -0.12, -0.06);
            bone('rightLowerArm', 0, 0.12, 0.06);
            bone('leftHand', 0, 0, 0);
            bone('rightHand', 0, 0, 0);
            bone('head', 0, 0, 0);
        }
        else if (id === 'cheer') {
            bone('leftUpperArm', -0.1, 0, 0.8); bone('rightUpperArm', -0.1, 0, -0.8);
            bone('leftLowerArm', 0, -0.1, -0.25); bone('rightLowerArm', 0, 0.1, 0.25);
            expressions.push(['happy', 0.65]);
        }
        return { bones, expressions, hips: null };
    } };
}
