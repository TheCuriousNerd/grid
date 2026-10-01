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
    const thickness = typeof data.strokeThickness === 'number' && Number.isFinite(data.strokeThickness)
        ? Math.min(2, Math.max(0, data.strokeThickness)) : 0;
    const rawBreaks = data.strokeBreaks ?? [];
    if (!Array.isArray(rawBreaks) || rawBreaks.length >= points.length
        || rawBreaks.some(index => !Number.isInteger(index) || index < 1 || index >= points.length)) throw new Error('Invalid drawing breaks');
    const breaks = new Set(rawBreaks);
    return { points, normal, width, thickness, breaks };
}

// Real, double-sided ink geometry. Round joins and end caps also make a
// single click a visible dot. No canvas texture, background, or panel frame.
export function createStrokeGeometry(data) {
    const { points, normal, width, thickness, breaks } = normalizeStrokeData(data);
    const vertices = [];
    const triangle = (a, b, c) => vertices.push(...a.toArray(), ...b.toArray(), ...c.toArray());
    const surface = (polygon) => {
        if (!thickness) {
            for(let i=1;i<polygon.length-1;i++) triangle(polygon[0],polygon[i],polygon[i+1]);
            return;
        }
        const offset=normal.clone().multiplyScalar(thickness/2);
        const top=polygon.map(point=>point.clone().add(offset));
        const bottom=polygon.map(point=>point.clone().sub(offset));
        for(let i=1;i<polygon.length-1;i++) { triangle(top[0],top[i],top[i+1]);triangle(bottom[0],bottom[i+1],bottom[i]); }
        for(let i=0;i<polygon.length;i++) { const j=(i+1)%polygon.length;triangle(top[i],bottom[i],top[j]);triangle(bottom[i],bottom[j],top[j]); }
    };
    const radius = width / 2;
    const reference = Math.abs(normal.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
    const u = reference.cross(normal).normalize();
    const v = normal.clone().cross(u).normalize();
    for (let i = 0; i < points.length; i++) {
        const point = points[i];
        const circle=Array.from({length:12}, (_,j)=>point.clone()
            .addScaledVector(u,Math.cos(j*Math.PI/6)*radius).addScaledVector(v,Math.sin(j*Math.PI/6)*radius));
        if (!thickness) {
            for(let j=0;j<12;j++) triangle(point,circle[j],circle[(j+1)%12]);
        } else surface(circle);
        if (!i || breaks.has(i)) continue;
        const previous = points[i - 1];
        const side = point.clone().sub(previous).cross(normal);
        if (side.lengthSq() < 1e-12) continue;
        side.normalize().multiplyScalar(radius);
        const a = previous.clone().add(side), b = previous.clone().sub(side);
        const c = point.clone().add(side), d = point.clone().sub(side);
        surface([a,b,d,c]);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    return geometry;
}

export class StrokeEntity extends Entity {
    _cacheStrokeShape() {
        this._strokeShape=[this.data.strokePoints,this.data.strokeBreaks,this.data.strokeWidth,this.data.strokeThickness];
    }

    setStrokeData(patch) {
        const data={...this.data,...patch};
        const geometry=createStrokeGeometry(data);
        Object.assign(this.data,patch);
        this.mesh.geometry.dispose();
        this.mesh.geometry=geometry;
        this._cacheStrokeShape();
    }

    onUpdate(deltaTime) {
        super.onUpdate(deltaTime);
        const shape=[this.data.strokePoints,this.data.strokeBreaks,this.data.strokeWidth,this.data.strokeThickness];
        if(this.mesh && this._strokeShape && shape.some((value,i)=>value!==this._strokeShape[i])) this.setStrokeData({});
    }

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
        this._cacheStrokeShape();
    }
}
