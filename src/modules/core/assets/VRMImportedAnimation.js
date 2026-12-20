// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';

/** Bake a canonical imported motion onto this VRM's raw bones. Unanimated
 * joints retain the model's idle pose rather than snapping to its T-pose. */
export function createVRMImportedAnimation(vrm, motion, name) {
    const humanoid = vrm?.humanoid;
    if (!humanoid) throw new Error('Imported humanoid animations require a VRM model.');
    const normalized = humanoid.getNormalizedPose(), raw = humanoid.getRawPose();
    const autoUpdate = humanoid.autoUpdateHumanBones;
    const nodes = Object.keys(humanoid.humanBones).map(key => [key, humanoid.getRawBoneNode(key)]).filter(([, node]) => node);
    const idle = vrm.scene.animations?.find(clip => clip.name === 'Grid Avatar / Idle');
    const base = new Map((idle?.tracks || [])
        .map(track => [track.name, track.createInterpolant()]));
    const duration = motion.duration, steps = Math.ceil(duration * 30), times = [];
    const values = new Map(nodes.map(([key]) => [key, []])), positions = [], expressions = new Map();
    try {
        humanoid.autoUpdateHumanBones = true;
        for (let i = 0; i <= steps; i++) {
            const time = duration * i / steps, frame = motion.sample(time, 'full');
            const rotations = new Map(frame.bones), pose = {};
            for (const [key, value] of rotations) {
                const rotation = [...value];
                if (vrm.meta?.metaVersion === '0') { rotation[0] *= -1; rotation[2] *= -1; }
                pose[key] = { rotation };
            }
            if (frame.hips) {
                pose.hips ||= {};
                pose.hips.position = frame.hips.map(value => value * humanoid.normalizedRestPose.hips.position[1]);
            }
            humanoid.resetNormalizedPose(); humanoid.setNormalizedPose(pose); humanoid.update();
            times.push(time);
            for (const [key, node] of nodes) {
                const idleRotation = base.get(`${node.uuid}.quaternion`), idleTime = time % (idle?.duration || 8);
                values.get(key).push(...(!rotations.has(key) && idleRotation ? idleRotation.evaluate(idleTime) : node.quaternion.toArray()));
                if (key === 'hips') {
                    const idlePosition = base.get(`${node.uuid}.position`);
                    positions.push(...(!frame.hips && idlePosition ? idlePosition.evaluate(idleTime) : node.position.toArray()));
                }
            }
            for (const [key, value] of frame.expressions) {
                if (!expressions.has(key)) expressions.set(key, Array(i).fill(0));
                expressions.get(key).push(value);
            }
            for (const samples of expressions.values()) if (samples.length <= i) samples.push(0);
        }
        const tracks = nodes.map(([key, node]) => new THREE.QuaternionKeyframeTrack(`${node.uuid}.quaternion`, times, values.get(key)));
        const hips = humanoid.getRawBoneNode('hips');
        if (hips) tracks.push(new THREE.VectorKeyframeTrack(`${hips.uuid}.position`, times, positions));
        for (const [key, samples] of expressions) {
            const target = vrm.expressionManager?.getExpressionTrackName(key);
            if (target) tracks.push(new THREE.NumberKeyframeTrack(target, times, samples));
        }
        return new THREE.AnimationClip(name, duration, tracks);
    } finally {
        humanoid.setNormalizedPose(normalized); humanoid.setRawPose(raw);
        humanoid.autoUpdateHumanBones = autoUpdate;
        vrm.scene.updateMatrixWorld(true);
    }
}
