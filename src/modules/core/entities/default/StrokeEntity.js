import * as THREE from 'three';
import { Entity } from '../Entity.js';

export const MAX_STROKE_POINTS = 1024;

export function normalizeStrokeData(data = {}) {
    if (!Array.isArray(data.strokePoints) || !data.strokePoints.length
        || data.strokePoints.length > MAX_STROKE_POINTS) throw new Error('Invalid drawing points');
    const points = data.strokePoints.map((point) => {
        if (!Array.isArray(point) || point.length !== 3
            || !point.every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 100000)) {
            throw new Error('Invalid drawing point');
        }
        return new THREE.Vector3(...point);
    });
    const rawNormal = data.strokeNormal;
    if (!Array.isArray(rawNormal) || rawNormal.length !== 3
        || !rawNormal.every((n) => typeof n === 'number' && Number.isFinite(n))) {
        throw new Error('Invalid drawing plane');
    }
    const normal = new THREE.Vector3(...rawNormal);
    if (normal.lengthSq() < 1e-8) throw new Error('Invalid drawing plane');
    normal.normalize();
    const width = typeof data.strokeWidth === 'number' && Number.isFinite(data.strokeWidth)
        ? Math.min(2, Math.max(0.005, data.strokeWidth)) : 0.04;
    return { points, normal, width };
}

// Real, double-sided ink geometry. Round joins and end caps also make a
// single click a visible dot. No canvas texture, background, or panel frame.
export function createStrokeGeometry(data) {
    const { points, normal, width } = normalizeStrokeData(data);
    const vertices = [];
    const triangle = (a, b, c) => vertices.push(...a.toArray(), ...b.toArray(), ...c.toArray());
    const radius = width / 2;
    const reference = Math.abs(normal.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
    const u = reference.cross(normal).normalize();
    const v = normal.clone().cross(u).normalize();
    for (let i = 0; i < points.length; i++) {
        const point = points[i];
        for (let j = 0; j < 12; j++) {
            const edge = (angle) => point.clone()
                .addScaledVector(u, Math.cos(angle) * radius)
                .addScaledVector(v, Math.sin(angle) * radius);
            triangle(point, edge(j * Math.PI / 6), edge((j + 1) * Math.PI / 6));
        }
        if (!i) continue;
        const previous = points[i - 1];
        const side = point.clone().sub(previous).cross(normal);
        if (side.lengthSq() < 1e-12) continue;
        side.normalize().multiplyScalar(radius);
        const a = previous.clone().add(side), b = previous.clone().sub(side);
        const c = point.clone().add(side), d = point.clone().sub(side);
        triangle(a, b, c);
        triangle(b, d, c);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    return geometry;
}

export class StrokeEntity extends Entity {
    async onCreate() {
        const normalized = normalizeStrokeData(this.data);
        this.data.strokeWidth = normalized.width;
        this.data.annotationKind = 'drawing';
        this.mesh = new THREE.Mesh(createStrokeGeometry(this.data), new THREE.MeshBasicMaterial({
            color: /^#[0-9a-f]{6}$/i.test(this.data.color) ? this.data.color : '#ffcc00',
            side: THREE.DoubleSide,
            polygonOffset: true,
            polygonOffsetFactor: -1,
            polygonOffsetUnits: -1
        }));
        this.mesh.position.copy(this.position);
        this.mesh.rotation.copy(this.rotation);
        this.mesh.scale.copy(this.scale);
    }
}
