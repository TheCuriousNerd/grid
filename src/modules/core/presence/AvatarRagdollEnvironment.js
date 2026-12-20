// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { playerAvatarVelocity } from '../../../../shared/avatar-model.js';

const MAX_COLLIDERS = 128;
const vector = value => new THREE.Vector3(...['x', 'y', 'z'].map(axis => Number.isFinite(value?.[axis]) ? value[axis] : 0));

/** Read-only scene input for a per-avatar physics world. Public queries enforce
 * active-layer visibility before a collider's exact geometry is borrowed.
 * Neither the avatar bodies nor their impulses enter the shared scene world.
 */
export function createAvatarRagdollEnvironment(grid, model, group, { bones = new Map(), toCanonical } = {}) {
    let previousRotation = null, angularVelocity = new THREE.Vector3();
    let previousOrigin = null;
    const previousPoints = new Map(), relativeVelocities = new Map();
    const bodyBone = name => name === 'hips' || name === 'spine' || name === 'head'
        || /^(left|right)(UpperArm|LowerArm|Hand|UpperLeg|LowerLeg|Foot)$/.test(name);
    const matrix = () => {
        model.updateWorldMatrix(true, false);
        const result = model.matrixWorld.clone();
        return result;
    };
    return {
        matrix,
        observe(delta) {
            const rotation = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().extractRotation(matrix()));
            angularVelocity.set(0, 0, 0);
            if (previousRotation && delta > 0 && delta <= 0.1) {
                const q = rotation.clone().multiply(previousRotation.clone().invert());
                if (q.w < 0) q.set(-q.x, -q.y, -q.z, -q.w);
                const sine = Math.hypot(q.x, q.y, q.z), angle = 2 * Math.atan2(sine, q.w);
                angularVelocity.set(q.x, q.y, q.z).multiplyScalar(sine > 1e-8 ? angle / (sine * delta) : 2 / delta).clampLength(0, 20);
            }
            const origin = group.getWorldPosition(new THREE.Vector3());
            const rootVelocity = previousOrigin && delta > 0 ? origin.clone().sub(previousOrigin).divideScalar(delta) : new THREE.Vector3();
            for (const [name, node] of bones) {
                if (!bodyBone(name)) continue;
                const point = node.getWorldPosition(new THREE.Vector3()), previous = previousPoints.get(name);
                const velocity = previous && delta > 0 && delta <= 0.1 ? point.clone().sub(previous).divideScalar(delta).sub(rootVelocity)
                    .sub(new THREE.Vector3().crossVectors(angularVelocity, point.clone().sub(origin))).clampLength(0, 10) : new THREE.Vector3();
                relativeVelocities.set(name, velocity); previousPoints.set(name, point);
            }
            previousOrigin = origin;
            previousRotation = rotation;
        },
        capture() {
            const scene = grid.modules.get('core.scene'), velocity = vector(playerAvatarVelocity(scene));
            if (scene?.walkMode && Number.isFinite(scene.walkVerticalVelocity)) velocity.y = scene.walkVerticalVelocity;
            velocity.clampLength(0, 40);
            const transform = matrix(), rotation = new THREE.Quaternion(), scale = new THREE.Vector3(), position = new THREE.Vector3();
            transform.decompose(position, rotation, scale);
            const origin = group.getWorldPosition(new THREE.Vector3());
            const yaw = new THREE.Euler().setFromQuaternion(rotation, 'YXZ').y;
            return { matrix: transform, origin, yaw, velocity, angularVelocity: angularVelocity.clone(),
                pose: toCanonical ? [...bones].map(([name, node]) => [name, toCanonical(name, node.quaternion.toArray())]) : null,
                hipsWorld: bones.get('hips')?.getWorldPosition(new THREE.Vector3()),
                relativeVelocities,
                gravity: grid.modules.get('core.physics')?.world?.gravity?.clone?.() || new THREE.Vector3(0, -9.81, 0) };
        },
        colliders(bounds) {
            const physics = grid.modules.get('core.physics');
            if (!physics?.api?.overlapBox || !physics.query || physics._enabled === false) return [];
            const center = bounds.getCenter(new THREE.Vector3()), halfExtents = bounds.getSize(new THREE.Vector3()).multiplyScalar(0.5);
            const hits = physics.api.overlapBox({ center, halfExtents, maxResults: MAX_COLLIDERS, triggers: 'exclude' });
            const result = [];
            for (const hit of hits) {
                // Recheck access after the query and never expose a foreign body.
                if (!physics.api.getProxy(hit.proxyId)) continue;
                const proxy = physics.query.proxies.get(hit.proxyId);
                if (!proxy?.enabled || proxy.trigger) continue;
                const body = physics.world?.bodies?.get(proxy.metadata?.bodyId);
                const velocity = body?.velocity?.clone?.() || new THREE.Vector3();
                const spin = body?.angularVelocity?.clone?.() || new THREE.Vector3();
                if (body?.position) velocity.add(new THREE.Vector3().subVectors(proxy.transform.position, body.position).cross(spin).negate());
                result.push({ proxy, velocity, angularVelocity: spin, material: body?.material });
            }
            return result;
        },
        identity: () => ({ query: grid.modules.get('core.physics')?.query,
            layer: grid.modules.get('core.spaces')?.api?.getActiveLayer?.() })
    };
}
