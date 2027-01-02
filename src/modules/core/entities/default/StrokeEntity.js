// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { FILL_DEPTH, INK_DEPTH } from '../../../../core/surfaceDepth.js';
import { flatlandSourceMaterial } from '../../../../core/FlatlandDepth.js';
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
    if (data.strokeRegion === true) {
        const rotation = new THREE.Quaternion().setFromUnitVectors(normal, new THREE.Vector3(0,0,1));
        const rings = [];
        points.forEach((point, i) => {
            if (!i || breaks.has(i)) rings.push([]);
            const {x,y} = point.clone().applyQuaternion(rotation);
            rings.at(-1).push(new THREE.Vector2(x,y));
        });
        if (rings.some(ring => ring.length < 3 || ring[0].equals(ring.at(-1)))) throw new Error('Invalid fill contour');
        const geometry = new THREE.BufferGeometry().setFromPoints(points);
        geometry.setIndex(THREE.ShapeUtils.triangulateShape(rings[0], rings.slice(1)).flat());
        geometry.computeVertexNormals();
        geometry.computeBoundingSphere();
        return geometry;
    }
    // Allocate the final GPU buffer once. Preview rebuilding used to create
    // arrays and cloned vectors for every triangle, leaving substantial GC
    // work after a dense erase gesture had already ended.
    const dotFloats = thickness ? 396 : 108;
    const segmentFloats = thickness ? 108 : 18;
    const vertices = new Float32Array(points.length * dotFloats
        + (points.length - 1 - breaks.size) * segmentFloats);
    let offset = 0;
    const write = (point, depth = 0) => {
        vertices[offset++] = point.x + normal.x * depth;
        vertices[offset++] = point.y + normal.y * depth;
        vertices[offset++] = point.z + normal.z * depth;
    };
    const triangle = (a, b, c, depth = 0) => { write(a, depth); write(b, depth); write(c, depth); };
    const surface = (polygon) => {
        if (!thickness) {
            for (let i=1;i<polygon.length-1;i++) triangle(polygon[0],polygon[i],polygon[i+1]);
            return;
        }
        const depth = thickness / 2;
        for (let i=1;i<polygon.length-1;i++) {
            triangle(polygon[0],polygon[i],polygon[i+1],depth);
            triangle(polygon[0],polygon[i+1],polygon[i],-depth);
        }
        for (let i=0;i<polygon.length;i++) {
            const j=(i+1)%polygon.length;
            write(polygon[i],depth); write(polygon[i],-depth); write(polygon[j],depth);
            write(polygon[i],-depth); write(polygon[j],-depth); write(polygon[j],depth);
        }
    };
    const radius = width / 2;
    const reference = Math.abs(normal.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
    const u = reference.cross(normal).normalize();
    const v = normal.clone().cross(u).normalize();
    const circle = Array.from({length:12}, () => new THREE.Vector3());
    const circleOffsets = circle.map((_,j) => u.clone().multiplyScalar(Math.cos(j*Math.PI/6)*radius)
        .addScaledVector(v,Math.sin(j*Math.PI/6)*radius));
    const corners = Array.from({length:4}, () => new THREE.Vector3());
    const side = new THREE.Vector3();
    for (let i=0;i<points.length;i++) {
        const point=points[i];
        for (let j=0;j<12;j++) circle[j].copy(point).add(circleOffsets[j]);
        if (!thickness) {
            for (let j=0;j<12;j++) triangle(point,circle[j],circle[(j+1)%12]);
        } else surface(circle);
        if (!i || breaks.has(i)) continue;
        const previous=points[i-1];
        side.copy(point).sub(previous).cross(normal);
        if (side.lengthSq()<1e-12) continue;
        side.normalize().multiplyScalar(radius);
        corners[0].copy(previous).add(side);
        corners[1].copy(previous).sub(side);
        corners[2].copy(point).sub(side);
        corners[3].copy(point).add(side);
        surface(corners);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(vertices.subarray(0,offset), 3));
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    return geometry;
}

export class StrokeEntity extends Entity {
    _disposeFill() {
        if (!this.fillMesh) return;
        this.fillMesh.removeFromParent();
        this.fillMesh.geometry.dispose();
        flatlandSourceMaterial(this.fillMesh.material).dispose();
        this.fillMesh = null;
    }

    onDestroy() {
        this._disposeFill();
        super.onDestroy();
    }

    _buildFill() {
        this._disposeFill();
        if (this.data.strokeRegion) return;
        const { points, normal, width, breaks } = normalizeStrokeData(this.data);
        // A hand-drawn loop closes when the two round caps meet. Never
        // bridge the gap left by an eraser cut.
        if (breaks.size || points.length < 3 || points[0].distanceTo(points.at(-1)) > width) return;
        if (points[0].distanceToSquared(points.at(-1)) < 1e-12) points.pop();
        const rotation = new THREE.Quaternion().setFromUnitVectors(normal, new THREE.Vector3(0,0,1));
        const contour = points.map(point => {
            const {x,y} = point.clone().applyQuaternion(rotation);
            return new THREE.Vector2(x,y);
        });
        const faces = THREE.ShapeUtils.triangulateShape(contour, []);
        if (!faces.length) return;
        const geometry = new THREE.BufferGeometry().setFromPoints(points);
        geometry.setIndex(faces.flat());
        const material = flatlandSourceMaterial(this.mesh.material).clone();
        Object.assign(material, FILL_DEPTH);
        const fill = this.fillMesh = new THREE.Mesh(geometry, material);
        fill.layers.mask = this.mesh.layers.mask;
        fill.userData.entityId = this.id;
        fill.userData.strokeFill = true;
        fill.userData.materialSurfaceIgnore = true;
        fill.renderOrder = -1;
        this.mesh.add(fill);
        this._refreshFill();
    }

    _refreshFill() {
        const fill = this.fillMesh;
        if (!fill) return;
        fill.visible = /^#[0-9a-f]{6}$/i.test(this.data.strokeFill);
        if (fill.visible) {
            fill.material.color.set(this.data.strokeFill);
            flatlandSourceMaterial(fill.material).color.copy(fill.material.color);
        }
    }

    applyStoredAppearance(options) {
        const changed = super.applyStoredAppearance(options);
        this._refreshFill();
        return changed;
    }

    setInkColor(field, color) {
        if (field !== 'color' && field !== 'strokeFill') return;
        this.data[field] = color;
        if (field === 'strokeFill') this._refreshFill();
        else {
            this.mesh.material.color.set(color);
            flatlandSourceMaterial(this.mesh.material).color.copy(this.mesh.material.color);
        }
    }

    _cacheStrokeShape() {
        this._buildFill();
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
            ...(this.data.strokeRegion === true ? FILL_DEPTH : INK_DEPTH)
        }));
        this.mesh.position.copy(this.position);
        this.mesh.rotation.copy(this.rotation);
        this.mesh.scale.copy(this.scale);
        this._cacheStrokeShape();
    }
}
