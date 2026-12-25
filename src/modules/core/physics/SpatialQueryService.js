// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';

const EPSILON = 1e-7;
const ALL_LAYERS = 0xffff;

export const SPATIAL_QUERY_LIMITS = Object.freeze({
    maxProxies: 4096,
    maxResults: 256,
    defaultResults: 64,
    maxCastSteps: 128,
    castRefinementSteps: 12,
    maxConvexVertices: 128,
    maxConvexTriangles: 512,
    maxMeshVertices: 16384,
    maxMeshTriangles: 32768,
    maxTrianglePairTests: 8192
});

function finite(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function positive(value, fallback = 0.5, max = 100000) {
    return THREE.MathUtils.clamp(Math.abs(finite(value, fallback)), EPSILON, max);
}

function vector(value, fallback = null) {
    if (value?.isVector3) return value.clone();
    if (Array.isArray(value) || ArrayBuffer.isView(value)) {
        return new THREE.Vector3(
            finite(value[0], fallback?.x || 0),
            finite(value[1], fallback?.y || 0),
            finite(value[2], fallback?.z || 0)
        );
    }
    const source = value && typeof value === 'object' ? value : fallback || {};
    return new THREE.Vector3(
        finite(source.x, fallback?.x || 0),
        finite(source.y, fallback?.y || 0),
        finite(source.z, fallback?.z || 0)
    );
}

function quaternion(value) {
    if (value?.isQuaternion) return value.clone().normalize();
    if (value?.isEuler) return new THREE.Quaternion().setFromEuler(value);
    if (value && typeof value === 'object' && Number.isFinite(Number(value.w))) {
        const result = new THREE.Quaternion(
            finite(value.x), finite(value.y), finite(value.z), finite(value.w, 1));
        return result.lengthSq() > EPSILON ? result.normalize() : new THREE.Quaternion();
    }
    if (value && typeof value === 'object') {
        return new THREE.Quaternion().setFromEuler(new THREE.Euler(
            finite(value.x), finite(value.y), finite(value.z), value.order || 'XYZ'));
    }
    return new THREE.Quaternion();
}

function mask(value, fallback = ALL_LAYERS) {
    const number = Number(value);
    return Number.isFinite(number) ? (Math.trunc(number) & ALL_LAYERS) : fallback;
}

function clonePlain(value, fallback = {}) {
    try {
        return value == null ? fallback : JSON.parse(JSON.stringify(value));
    } catch {
        return fallback;
    }
}

function flatVertices(value, limit, label) {
    const source = value;
    if (!Array.isArray(source) && !ArrayBuffer.isView(source)) {
        throw new Error(`${label} vertices must be an array`);
    }
    const vertices = [];
    if (source.length && typeof source[0] === 'number') {
        if (source.length % 3 !== 0) throw new Error(`${label} vertices must contain XYZ triples`);
        if (source.length / 3 < 3 || source.length / 3 > limit) {
            throw new Error(`${label} must contain between 3 and ${limit} vertices`);
        }
        for (let index = 0; index < source.length; index += 3) {
            vertices.push(new THREE.Vector3(
                finite(source[index]), finite(source[index + 1]), finite(source[index + 2])));
        }
    } else {
        if (source.length < 3 || source.length > limit) {
            throw new Error(`${label} must contain between 3 and ${limit} vertices`);
        }
        for (const entry of source) vertices.push(vector(entry));
    }
    return vertices;
}

function indexedTriangles(vertices, value, maxTriangles) {
    const source = value;
    const hasIndices = (Array.isArray(source) || ArrayBuffer.isView(source)) && source.length;
    if (hasIndices
        && (source.length % 3 !== 0 || source.length / 3 > maxTriangles)) {
        throw new Error(`Shape must contain complete triangles (maximum ${maxTriangles})`);
    }
    const indices = hasIndices
        ? Array.from(source, (entry) => Math.trunc(finite(entry, -1)))
        : [...vertices.keys()];
    if (indices.length % 3 !== 0 || indices.length / 3 > maxTriangles) {
        throw new Error(`Shape must contain complete triangles (maximum ${maxTriangles})`);
    }
    const triangles = [];
    for (let index = 0; index < indices.length; index += 3) {
        const a = indices[index];
        const b = indices[index + 1];
        const c = indices[index + 2];
        if (a < 0 || b < 0 || c < 0 || a >= vertices.length || b >= vertices.length || c >= vertices.length) {
            throw new Error('Shape triangle index is out of range');
        }
        if (a === b || b === c || a === c) continue;
        triangles.push([a, b, c]);
    }
    return triangles;
}

// Small creator-authored convex hulls may omit faces. This bounded O(n^4)
// fallback keeps the serialized format friendly without hiding unbounded work.
function convexHullTriangles(vertices) {
    if (vertices.length > 32) {
        throw new Error('Convex shapes with more than 32 vertices must provide triangle indices');
    }
    const triangles = [];
    const keys = new Set();
    const ab = new THREE.Vector3();
    const ac = new THREE.Vector3();
    const normal = new THREE.Vector3();
    for (let a = 0; a < vertices.length - 2; a++) {
        for (let b = a + 1; b < vertices.length - 1; b++) {
            for (let c = b + 1; c < vertices.length; c++) {
                ab.subVectors(vertices[b], vertices[a]);
                ac.subVectors(vertices[c], vertices[a]);
                normal.crossVectors(ab, ac);
                if (normal.lengthSq() <= EPSILON) continue;
                let positiveSide = false;
                let negativeSide = false;
                for (let index = 0; index < vertices.length; index++) {
                    if (index === a || index === b || index === c) continue;
                    const side = normal.dot(new THREE.Vector3().subVectors(vertices[index], vertices[a]));
                    positiveSide ||= side > 1e-6;
                    negativeSide ||= side < -1e-6;
                    if (positiveSide && negativeSide) break;
                }
                if (positiveSide && negativeSide) continue;
                const face = positiveSide ? [a, c, b] : [a, b, c];
                const key = [...face].sort((x, y) => x - y).join(':');
                if (!keys.has(key)) {
                    keys.add(key);
                    triangles.push(face);
                }
            }
        }
    }
    if (!triangles.length) throw new Error('Convex vertices do not form a volume');
    return triangles;
}

export function normalizeSpatialShape(value = {}) {
    const source = value && typeof value === 'object' ? value : {};
    const type = String(source.type || source.shape || 'box').toLowerCase();
    if (type === 'grid-slab') return { type, halfHeight: positive(source.halfHeight, 0.05) };
    if (type === 'sphere' || type === 'ball') {
        return { type: 'sphere', radius: positive(source.radius) };
    }
    if (type === 'capsule') {
        return {
            type: 'capsule',
            radius: positive(source.radius, 0.3),
            halfHeight: Math.max(0, finite(source.halfHeight, finite(source.height, 1) / 2))
        };
    }
    if (type === 'box' || type === 'cuboid') {
        const half = source.halfExtents || source.halfSize;
        const size = source.size;
        return {
            type: 'box',
            halfExtents: new THREE.Vector3(
                positive(half?.x, positive(size?.x, 1) / 2),
                positive(half?.y, positive(size?.y, 1) / 2),
                positive(half?.z, positive(size?.z, 1) / 2)
            )
        };
    }
    if (type === 'convex') {
        const vertices = flatVertices(
            source.vertices, SPATIAL_QUERY_LIMITS.maxConvexVertices, 'Convex shape');
        const triangles = source.indices?.length
            ? indexedTriangles(vertices, source.indices, SPATIAL_QUERY_LIMITS.maxConvexTriangles)
            : convexHullTriangles(vertices);
        return { type: 'convex', vertices, triangles };
    }
    if (type === 'mesh' || type === 'trimesh' || type === 'static-mesh') {
        if (source.static === false) throw new Error('Triangle-mesh query shapes must be static');
        const vertices = flatVertices(
            source.vertices, SPATIAL_QUERY_LIMITS.maxMeshVertices, 'Static mesh');
        const triangles = indexedTriangles(
            vertices, source.indices, SPATIAL_QUERY_LIMITS.maxMeshTriangles);
        return { type: 'mesh', vertices, triangles, static: true };
    }
    throw new Error(`Unsupported spatial shape '${type}'`);
}

function cloneSpatialShape(value) {
    if (!value || typeof value !== 'object') return normalizeSpatialShape(value);
    if (value.type === 'sphere' && Number.isFinite(value.radius)) {
        return { type: 'sphere', radius: value.radius };
    }
    if (value.type === 'capsule' && Number.isFinite(value.radius)
        && Number.isFinite(value.halfHeight)) {
        return { type: 'capsule', radius: value.radius, halfHeight: value.halfHeight };
    }
    if (value.type === 'box' && value.halfExtents?.isVector3) {
        return { type: 'box', halfExtents: value.halfExtents.clone() };
    }
    if ((value.type === 'convex' || value.type === 'mesh')
        && Array.isArray(value.vertices) && Array.isArray(value.triangles)) {
        return {
            type: value.type,
            vertices: value.vertices.map((entry) => vector(entry)),
            triangles: value.triangles.map((entry) => [...entry]),
            ...(value.type === 'mesh' ? { static: true } : {})
        };
    }
    return normalizeSpatialShape(value);
}

function normalizeTransform(source = {}) {
    const scale = vector(source.scale, { x: 1, y: 1, z: 1 });
    scale.set(Math.abs(scale.x) || 1, Math.abs(scale.y) || 1, Math.abs(scale.z) || 1);
    return {
        position: vector(source.position || source.center),
        rotation: quaternion(source.rotation || source.quaternion),
        scale
    };
}

function transformVertex(vertex, transform, output = new THREE.Vector3()) {
    return output.copy(vertex).multiply(transform.scale)
        .applyQuaternion(transform.rotation).add(transform.position);
}

function worldShape(shape, transform) {
    if (shape.type === 'grid-slab') {
        const y = transform.position.y;
        const half = shape.halfHeight * transform.scale.y;
        return { type: shape.type, top: y + half, bottom: y - half };
    }
    if (shape.type === 'sphere') {
        return {
            type: 'sphere',
            center: transform.position.clone(),
            radius: shape.radius * Math.max(transform.scale.x, transform.scale.y, transform.scale.z)
        };
    }
    if (shape.type === 'capsule') {
        const axis = new THREE.Vector3(0, 1, 0).applyQuaternion(transform.rotation);
        const halfHeight = shape.halfHeight * transform.scale.y;
        const radius = shape.radius * Math.max(transform.scale.x, transform.scale.z);
        return {
            type: 'capsule',
            a: transform.position.clone().addScaledVector(axis, -halfHeight),
            b: transform.position.clone().addScaledVector(axis, halfHeight),
            radius
        };
    }
    if (shape.type === 'box') {
        return {
            type: 'box',
            center: transform.position.clone(),
            rotation: transform.rotation.clone(),
            halfExtents: shape.halfExtents.clone().multiply(transform.scale)
        };
    }
    const vertices = shape.vertices.map((entry) => transformVertex(entry, transform));
    return { type: shape.type, vertices, triangles: shape.triangles };
}

function shapeAABB(shape, output = new THREE.Box3()) {
    output.makeEmpty();
    if (shape.type === 'grid-slab') {
        // Cover every finite coordinate in the broad phase and proxy snapshots.
        // Narrow-phase tests only use the two Y planes.
        output.min.set(-Number.MAX_VALUE, shape.bottom, -Number.MAX_VALUE);
        output.max.set(Number.MAX_VALUE, shape.top, Number.MAX_VALUE);
        return output;
    }
    if (shape.type === 'sphere') {
        const radius = new THREE.Vector3(shape.radius, shape.radius, shape.radius);
        output.min.copy(shape.center).sub(radius);
        output.max.copy(shape.center).add(radius);
        return output;
    }
    if (shape.type === 'capsule') {
        output.expandByPoint(shape.a).expandByPoint(shape.b).expandByScalar(shape.radius);
        return output;
    }
    if (shape.type === 'box') {
        for (const corner of boxCorners(shape)) output.expandByPoint(corner);
        return output;
    }
    for (const entry of shape.vertices) output.expandByPoint(entry);
    return output;
}

function boxAxes(box) {
    return [
        new THREE.Vector3(1, 0, 0).applyQuaternion(box.rotation),
        new THREE.Vector3(0, 1, 0).applyQuaternion(box.rotation),
        new THREE.Vector3(0, 0, 1).applyQuaternion(box.rotation)
    ];
}

function boxCorners(box) {
    const axes = boxAxes(box);
    const corners = [];
    for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) {
        corners.push(box.center.clone()
            .addScaledVector(axes[0], x * box.halfExtents.x)
            .addScaledVector(axes[1], y * box.halfExtents.y)
            .addScaledVector(axes[2], z * box.halfExtents.z));
    }
    return corners;
}

function boxLocalPoint(box, point, output = new THREE.Vector3()) {
    return output.copy(point).sub(box.center)
        .applyQuaternion(box.rotation.clone().invert());
}

function closestPointOnBox(box, point, output = new THREE.Vector3()) {
    const local = boxLocalPoint(box, point, output);
    local.clamp(box.halfExtents.clone().multiplyScalar(-1), box.halfExtents);
    return local.applyQuaternion(box.rotation).add(box.center);
}

function closestPointOnSegment(point, a, b, output = new THREE.Vector3()) {
    const ab = new THREE.Vector3().subVectors(b, a);
    const lengthSq = ab.lengthSq();
    const t = lengthSq > EPSILON
        ? THREE.MathUtils.clamp(new THREE.Vector3().subVectors(point, a).dot(ab) / lengthSq, 0, 1)
        : 0;
    return output.copy(a).addScaledVector(ab, t);
}

function segmentSegmentDistanceSq(a0, a1, b0, b1) {
    const u = new THREE.Vector3().subVectors(a1, a0);
    const v = new THREE.Vector3().subVectors(b1, b0);
    const w = new THREE.Vector3().subVectors(a0, b0);
    const a = u.dot(u);
    const b = u.dot(v);
    const c = v.dot(v);
    const d = u.dot(w);
    const e = v.dot(w);
    const denominator = a * c - b * b;
    let sN = denominator;
    let tN = denominator;
    let sD = denominator;
    let tD = denominator;
    if (denominator < EPSILON) {
        sN = 0;
        sD = 1;
        tN = e;
        tD = c;
    } else {
        sN = b * e - c * d;
        tN = a * e - b * d;
        if (sN < 0) {
            sN = 0;
            tN = e;
            tD = c;
        } else if (sN > sD) {
            sN = sD;
            tN = e + b;
            tD = c;
        }
    }
    if (tN < 0) {
        tN = 0;
        if (-d < 0) sN = 0;
        else if (-d > a) sN = sD;
        else { sN = -d; sD = a; }
    } else if (tN > tD) {
        tN = tD;
        if (-d + b < 0) sN = 0;
        else if (-d + b > a) sN = sD;
        else { sN = -d + b; sD = a; }
    }
    const sc = Math.abs(sN) < EPSILON ? 0 : sN / sD;
    const tc = Math.abs(tN) < EPSILON ? 0 : tN / tD;
    return w.addScaledVector(u, sc).addScaledVector(v, -tc).lengthSq();
}

function segmentBoxDistanceSq(a, b, box) {
    const inverse = box.rotation.clone().invert();
    const localA = a.clone().sub(box.center).applyQuaternion(inverse);
    const localB = b.clone().sub(box.center).applyQuaternion(inverse);
    const bounds = new THREE.Box3(
        box.halfExtents.clone().multiplyScalar(-1), box.halfExtents.clone());
    const direction = localB.clone().sub(localA);
    const length = direction.length();
    if (length <= EPSILON) return bounds.clampPoint(localA, new THREE.Vector3()).distanceToSquared(localA);
    const ray = new THREE.Ray(localA, direction.clone().multiplyScalar(1 / length));
    const hit = ray.intersectBox(bounds, new THREE.Vector3());
    if (hit && hit.distanceTo(localA) <= length + EPSILON) return 0;
    // Squared distance to a convex box along a segment is convex. A fixed
    // ternary search is deterministic and keeps the narrow phase bounded.
    let lo = 0;
    let hi = 1;
    const point = new THREE.Vector3();
    const closest = new THREE.Vector3();
    const sample = (t) => {
        point.copy(localA).lerp(localB, t);
        bounds.clampPoint(point, closest);
        return point.distanceToSquared(closest);
    };
    for (let index = 0; index < 32; index++) {
        const third = (hi - lo) / 3;
        const aT = lo + third;
        const bT = hi - third;
        if (sample(aT) <= sample(bT)) hi = bT;
        else lo = aT;
    }
    return sample((lo + hi) / 2);
}

function rayCapsuleDistance(ray, capsule, maxDistance) {
    const ba = new THREE.Vector3().subVectors(capsule.b, capsule.a);
    const oa = new THREE.Vector3().subVectors(ray.origin, capsule.a);
    const baba = ba.dot(ba);
    const bard = ba.dot(ray.direction);
    const baoa = ba.dot(oa);
    const rdoa = ray.direction.dot(oa);
    const oaoa = oa.dot(oa);
    const qa = baba - bard * bard;
    const qb = baba * rdoa - baoa * bard;
    const qc = baba * oaoa - baoa * baoa - capsule.radius * capsule.radius * baba;
    let result = Infinity;
    const discriminant = qb * qb - qa * qc;
    if (Math.abs(qa) > EPSILON && discriminant >= 0) {
        const t = (-qb - Math.sqrt(discriminant)) / qa;
        const y = baoa + t * bard;
        if (t >= 0 && y > 0 && y < baba) result = t;
    }
    for (const center of [capsule.a, capsule.b]) {
        const hit = ray.intersectSphere(new THREE.Sphere(center, capsule.radius), new THREE.Vector3());
        if (hit) result = Math.min(result, hit.distanceTo(ray.origin));
    }
    return result <= maxDistance + EPSILON ? result : null;
}

function rayBoxHit(ray, box, maxDistance) {
    const inverse = box.rotation.clone().invert();
    const origin = ray.origin.clone().sub(box.center).applyQuaternion(inverse);
    const direction = ray.direction.clone().applyQuaternion(inverse);
    const localRay = new THREE.Ray(origin, direction);
    const bounds = new THREE.Box3(
        box.halfExtents.clone().multiplyScalar(-1), box.halfExtents.clone());
    const localPoint = localRay.intersectBox(bounds, new THREE.Vector3());
    if (!localPoint) return null;
    const point = localPoint.clone().applyQuaternion(box.rotation).add(box.center);
    const distance = point.distanceTo(ray.origin);
    if (distance > maxDistance + EPSILON) return null;
    const normal = new THREE.Vector3();
    const deltas = [
        Math.abs(Math.abs(localPoint.x) - box.halfExtents.x),
        Math.abs(Math.abs(localPoint.y) - box.halfExtents.y),
        Math.abs(Math.abs(localPoint.z) - box.halfExtents.z)
    ];
    const axis = deltas.indexOf(Math.min(...deltas));
    normal.set(axis === 0 ? Math.sign(localPoint.x) || 1 : 0,
        axis === 1 ? Math.sign(localPoint.y) || 1 : 0,
        axis === 2 ? Math.sign(localPoint.z) || 1 : 0).applyQuaternion(box.rotation);
    return { distance, point, normal };
}

function shapeTriangles(shape) {
    if (shape.type !== 'mesh' && shape.type !== 'convex') return [];
    return shape.triangles.map(([a, b, c]) => [shape.vertices[a], shape.vertices[b], shape.vertices[c]]);
}

function rayShapeHit(ray, shape, maxDistance) {
    if (shape.type === 'grid-slab') {
        if (!ray.direction.y) return null;
        const y = ray.origin.y;
        const top = y >= shape.top || (y > shape.bottom && ray.direction.y > 0);
        const distance = ((top ? shape.top : shape.bottom) - y) / ray.direction.y;
        if (!Number.isFinite(distance) || distance < 0 || distance > maxDistance) return null;
        return { distance, point: ray.at(distance, new THREE.Vector3()), normal: new THREE.Vector3(0, top ? 1 : -1, 0) };
    }
    if (shape.type === 'sphere') {
        const point = ray.intersectSphere(
            new THREE.Sphere(shape.center, shape.radius), new THREE.Vector3());
        if (!point) return null;
        const distance = point.distanceTo(ray.origin);
        if (distance > maxDistance + EPSILON) return null;
        return { distance, point, normal: point.clone().sub(shape.center).normalize() };
    }
    if (shape.type === 'box') return rayBoxHit(ray, shape, maxDistance);
    if (shape.type === 'capsule') {
        const distance = rayCapsuleDistance(ray, shape, maxDistance);
        if (distance === null) return null;
        const point = ray.at(distance, new THREE.Vector3());
        const center = closestPointOnSegment(point, shape.a, shape.b);
        return { distance, point, normal: point.clone().sub(center).normalize() };
    }
    let best = null;
    for (const [a, b, c] of shapeTriangles(shape)) {
        const point = ray.intersectTriangle(a, b, c, false, new THREE.Vector3());
        if (!point) continue;
        const distance = point.distanceTo(ray.origin);
        if (distance > maxDistance + EPSILON || best && distance >= best.distance) continue;
        const normal = new THREE.Triangle(a, b, c).getNormal(new THREE.Vector3());
        if (normal.dot(ray.direction) > 0) normal.negate();
        best = { distance, point, normal };
    }
    return best;
}

function pointInsideMesh(point, shape) {
    const direction = new THREE.Vector3(0.9327, 0.2843, 0.2231).normalize();
    const ray = new THREE.Ray(point, direction);
    const distances = [];
    for (const [a, b, c] of shapeTriangles(shape)) {
        const hit = ray.intersectTriangle(a, b, c, false, new THREE.Vector3());
        if (!hit) continue;
        const distance = hit.distanceTo(point);
        if (distance > EPSILON && !distances.some((entry) => Math.abs(entry - distance) < 1e-5)) {
            distances.push(distance);
        }
    }
    return distances.length % 2 === 1;
}

function pointShapeDistance(point, shape) {
    if (shape.type === 'sphere') return Math.max(0, point.distanceTo(shape.center) - shape.radius);
    if (shape.type === 'capsule') {
        return Math.max(0, point.distanceTo(closestPointOnSegment(point, shape.a, shape.b)) - shape.radius);
    }
    if (shape.type === 'box') return point.distanceTo(closestPointOnBox(shape, point));
    if (pointInsideMesh(point, shape)) return 0;
    let distanceSq = Infinity;
    const closest = new THREE.Vector3();
    for (const [a, b, c] of shapeTriangles(shape)) {
        new THREE.Triangle(a, b, c).closestPointToPoint(point, closest);
        distanceSq = Math.min(distanceSq, closest.distanceToSquared(point));
    }
    return Math.sqrt(distanceSq);
}

function capsuleShapeDistanceSq(capsule, shape) {
    if (shape.type === 'sphere') {
        const distance = closestPointOnSegment(shape.center, capsule.a, capsule.b)
            .distanceTo(shape.center) - shape.radius;
        return Math.max(0, distance) ** 2;
    }
    if (shape.type === 'capsule') {
        const distance = Math.sqrt(segmentSegmentDistanceSq(capsule.a, capsule.b, shape.a, shape.b))
            - shape.radius;
        return Math.max(0, distance) ** 2;
    }
    if (shape.type === 'box') return segmentBoxDistanceSq(capsule.a, capsule.b, shape);
    const distanceSq = capsuleTrianglesDistanceSq(capsule, shapeTriangles(shape));
    if (distanceSq === 0 || pointInsideMesh(capsule.a, shape) || pointInsideMesh(capsule.b, shape)) return 0;
    return distanceSq;
}

function capsuleTrianglesDistanceSq(capsule, triangles) {
    let distanceSq = Infinity;
    const segment = new THREE.Line3(capsule.a, capsule.b);
    const point = new THREE.Vector3();
    const closest = new THREE.Vector3();
    for (const [a, b, c] of triangles) {
        const triangle = new THREE.Triangle(a, b, c);
        if (segmentIntersectsTriangle(capsule.a, capsule.b, triangle)) return 0;
        for (const endpoint of [capsule.a, capsule.b]) {
            triangle.closestPointToPoint(endpoint, closest);
            distanceSq = Math.min(distanceSq, closest.distanceToSquared(endpoint));
        }
        for (const vertex of [a, b, c]) {
            segment.closestPointToPoint(vertex, true, point);
            distanceSq = Math.min(distanceSq, point.distanceToSquared(vertex));
        }
        for (const [x, y] of [[a, b], [b, c], [c, a]]) {
            distanceSq = Math.min(distanceSq,
                segmentSegmentDistanceSq(capsule.a, capsule.b, x, y));
        }
    }
    return distanceSq;
}

function boxesOverlap(a, b) {
    const axesA = boxAxes(a);
    const axesB = boxAxes(b);
    const rotation = [[], [], []];
    const absolute = [[], [], []];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
        rotation[i][j] = axesA[i].dot(axesB[j]);
        absolute[i][j] = Math.abs(rotation[i][j]) + 1e-8;
    }
    const translationWorld = b.center.clone().sub(a.center);
    const translation = axesA.map((axis) => translationWorld.dot(axis));
    const halfA = [a.halfExtents.x, a.halfExtents.y, a.halfExtents.z];
    const halfB = [b.halfExtents.x, b.halfExtents.y, b.halfExtents.z];
    for (let i = 0; i < 3; i++) {
        const rb = halfB[0] * absolute[i][0] + halfB[1] * absolute[i][1] + halfB[2] * absolute[i][2];
        if (Math.abs(translation[i]) > halfA[i] + rb) return false;
    }
    for (let j = 0; j < 3; j++) {
        const ra = halfA[0] * absolute[0][j] + halfA[1] * absolute[1][j] + halfA[2] * absolute[2][j];
        const projected = Math.abs(translation[0] * rotation[0][j]
            + translation[1] * rotation[1][j] + translation[2] * rotation[2][j]);
        if (projected > ra + halfB[j]) return false;
    }
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
        const ra = halfA[(i + 1) % 3] * absolute[(i + 2) % 3][j]
            + halfA[(i + 2) % 3] * absolute[(i + 1) % 3][j];
        const rb = halfB[(j + 1) % 3] * absolute[i][(j + 2) % 3]
            + halfB[(j + 2) % 3] * absolute[i][(j + 1) % 3];
        const projected = Math.abs(
            translation[(i + 2) % 3] * rotation[(i + 1) % 3][j]
            - translation[(i + 1) % 3] * rotation[(i + 2) % 3][j]);
        if (projected > ra + rb) return false;
    }
    return true;
}

function segmentIntersectsBox(a, b, box) {
    return segmentBoxDistanceSq(a, b, box) <= EPSILON;
}

function segmentIntersectsTriangle(a, b, triangle) {
    const direction = b.clone().sub(a);
    const length = direction.length();
    if (length <= EPSILON) {
        return triangle.closestPointToPoint(a, new THREE.Vector3()).distanceToSquared(a) <= EPSILON;
    }
    const hit = new THREE.Ray(a, direction.multiplyScalar(1 / length))
        .intersectTriangle(triangle.a, triangle.b, triangle.c, false, new THREE.Vector3());
    if (hit && hit.distanceToSquared(a) <= length * length + EPSILON) return true;
    for (const endpoint of [a, b]) {
        if (triangle.closestPointToPoint(endpoint, new THREE.Vector3())
            .distanceToSquared(endpoint) <= EPSILON) return true;
    }
    return false;
}

function triangleIntersectsBox(a, b, c, box) {
    const inverse = box.rotation.clone().invert();
    const local = [a, b, c].map((entry) => entry.clone().sub(box.center).applyQuaternion(inverse));
    const bounds = new THREE.Box3(
        box.halfExtents.clone().multiplyScalar(-1), box.halfExtents.clone());
    return bounds.intersectsTriangle(new THREE.Triangle(local[0], local[1], local[2]));
}

function trianglesOverlap(a, b) {
    for (const [start, end] of [[a.a, a.b], [a.b, a.c], [a.c, a.a]]) {
        if (segmentIntersectsTriangle(start, end, b)) return true;
    }
    for (const [start, end] of [[b.a, b.b], [b.b, b.c], [b.c, b.a]]) {
        if (segmentIntersectsTriangle(start, end, a)) return true;
    }
    return false;
}

function polyShapesOverlap(a, b) {
    if (!shapeAABB(a).intersectsBox(shapeAABB(b))) return false;
    if (pointInsideMesh(a.vertices[0], b) || pointInsideMesh(b.vertices[0], a)) return true;
    const trianglesA = shapeTriangles(a);
    const trianglesB = shapeTriangles(b);
    let pairTests = 0;
    for (const [a0, a1, a2] of trianglesA) {
        const triangleA = new THREE.Triangle(a0, a1, a2);
        const boundsA = new THREE.Box3().setFromPoints([a0, a1, a2]);
        for (const [b0, b1, b2] of trianglesB) {
            pairTests++;
            // The narrow phase is intentionally hard-capped. Conservatively
            // retain the broad-phase overlap when authored meshes exceed it.
            if (pairTests > SPATIAL_QUERY_LIMITS.maxTrianglePairTests) return true;
            const boundsB = new THREE.Box3().setFromPoints([b0, b1, b2]);
            if (!boundsA.intersectsBox(boundsB)) continue;
            if (trianglesOverlap(triangleA, new THREE.Triangle(b0, b1, b2))) return true;
        }
    }
    return false;
}

function boxShapeOverlap(box, shape) {
    if (shape.type === 'sphere') {
        return closestPointOnBox(box, shape.center).distanceToSquared(shape.center)
            <= shape.radius * shape.radius + EPSILON;
    }
    if (shape.type === 'capsule') {
        return segmentBoxDistanceSq(shape.a, shape.b, box)
            <= shape.radius * shape.radius + EPSILON;
    }
    if (shape.type === 'box') return boxesOverlap(box, shape);
    for (const vertex of shape.vertices) {
        const local = boxLocalPoint(box, vertex);
        if (Math.abs(local.x) <= box.halfExtents.x + EPSILON
            && Math.abs(local.y) <= box.halfExtents.y + EPSILON
            && Math.abs(local.z) <= box.halfExtents.z + EPSILON) return true;
    }
    for (const [a, b, c] of shapeTriangles(shape)) {
        if (triangleIntersectsBox(a, b, c, box)
            || segmentIntersectsBox(a, b, box)
            || segmentIntersectsBox(b, c, box)
            || segmentIntersectsBox(c, a, box)) return true;
    }
    return pointInsideMesh(box.center, shape);
}

function overlaps(query, shape) {
    if (shape.type === 'grid-slab' || query.type === 'grid-slab') {
        return shapeAABB(query).intersectsBox(shapeAABB(shape));
    }
    if (query.type === 'sphere') return pointShapeDistance(query.center, shape) <= query.radius + EPSILON;
    if (query.type === 'capsule') {
        return capsuleShapeDistanceSq(query, shape) <= query.radius * query.radius + EPSILON;
    }
    if (query.type === 'box') return boxShapeOverlap(query, shape);
    if (shape.type === 'sphere') return pointShapeDistance(shape.center, query) <= shape.radius + EPSILON;
    if (shape.type === 'capsule') {
        return capsuleShapeDistanceSq(shape, query) <= shape.radius * shape.radius + EPSILON;
    }
    if (shape.type === 'box') return boxShapeOverlap(shape, query);
    return polyShapesOverlap(query, shape);
}

function queryCenter(shape) {
    if (shape.center) return shape.center;
    if (shape.type === 'capsule') return shape.a.clone().add(shape.b).multiplyScalar(0.5);
    return shapeAABB(shape).getCenter(new THREE.Vector3());
}

function approximateContact(query, target, bounds = null) {
    const center = queryCenter(query);
    if (target.type === 'grid-slab') {
        bounds ??= shapeAABB(query);
        const top = target.top - bounds.min.y <= bounds.max.y - target.bottom;
        return {
            point: center.clone().setY(top ? target.top : target.bottom),
            normal: new THREE.Vector3(0, top ? 1 : -1, 0)
        };
    }
    let point;
    if (target.type === 'sphere') {
        const normal = center.clone().sub(target.center);
        if (normal.lengthSq() <= EPSILON) normal.set(0, 1, 0);
        normal.normalize();
        point = target.center.clone().addScaledVector(normal, target.radius);
        return { point, normal };
    }
    if (target.type === 'capsule') {
        point = closestPointOnSegment(center, target.a, target.b);
        const normal = center.clone().sub(point);
        if (normal.lengthSq() <= EPSILON) normal.set(0, 1, 0);
        normal.normalize();
        point.addScaledVector(normal, target.radius);
        return { point, normal };
    }
    if (target.type === 'box') {
        point = closestPointOnBox(target, center);
        const normal = center.clone().sub(point);
        if (normal.lengthSq() <= EPSILON) normal.copy(center).sub(target.center);
        if (normal.lengthSq() <= EPSILON) normal.set(0, 1, 0);
        return { point, normal: normal.normalize() };
    }
    let bestPoint = null;
    let bestDistance = Infinity;
    const candidate = new THREE.Vector3();
    let bestNormal = new THREE.Vector3(0, 1, 0);
    for (const [a, b, c] of shapeTriangles(target)) {
        const triangle = new THREE.Triangle(a, b, c);
        triangle.closestPointToPoint(center, candidate);
        const distance = candidate.distanceToSquared(center);
        if (distance < bestDistance) {
            bestDistance = distance;
            bestPoint = candidate.clone();
            bestNormal = triangle.getNormal(new THREE.Vector3());
            if (bestNormal.dot(center.clone().sub(candidate)) < 0) bestNormal.negate();
        }
    }
    return { point: bestPoint || center.clone(), normal: bestNormal };
}

function translatedShape(shape, delta) {
    if (shape.type === 'sphere') return { ...shape, center: shape.center.clone().add(delta) };
    if (shape.type === 'capsule') {
        return { ...shape, a: shape.a.clone().add(delta), b: shape.b.clone().add(delta) };
    }
    if (shape.type === 'box') return { ...shape, center: shape.center.clone().add(delta) };
    return { ...shape, vertices: shape.vertices.map((entry) => entry.clone().add(delta)) };
}

function sweepShapeHit(query, target, direction, distance, steps, {
    escapeInitialOverlap = false, overlap = overlaps
} = {}) {
    if (target.type === 'grid-slab') {
        // Solve first contact exactly, even when a long cast crosses both
        // faces between two samples. A capsule can slide out of initial contact.
        const bounds = shapeAABB(query);
        const contact = approximateContact(query, target, bounds);
        const gap = Math.max(bounds.min.y - target.top, target.bottom - bounds.max.y);
        const speed = -direction.y * contact.normal.y;
        if (gap > 0 && speed <= 0) return null;
        if (gap <= 0 && escapeInitialOverlap && speed <= EPSILON) return null;
        const travel = gap > 0 ? gap / speed : 0;
        if (travel > distance) return null;
        contact.point.x += direction.x * travel;
        contact.point.z += direction.z * travel;
        return { distance: travel, toi: travel / distance, ...contact };
    }
    let previousT = 0;
    let foundT = overlap(query, target) ? 0 : null;
    if (foundT === 0 && escapeInitialOverlap) {
        const contact = approximateContact(query, target);
        if (contact.normal.dot(direction) >= -EPSILON) return null;
    }
    for (let step = 1; foundT === null && step <= steps; step++) {
        const currentT = distance * step / steps;
        const moved = translatedShape(query, direction.clone().multiplyScalar(currentT));
        if (overlap(moved, target)) {
            let lo = previousT;
            let hi = currentT;
            for (let refine = 0; refine < SPATIAL_QUERY_LIMITS.castRefinementSteps; refine++) {
                const mid = (lo + hi) / 2;
                const sample = translatedShape(query, direction.clone().multiplyScalar(mid));
                if (overlap(sample, target)) hi = mid;
                else lo = mid;
            }
            foundT = hi;
        }
        previousT = currentT;
    }
    if (foundT === null) return null;
    const moved = translatedShape(query, direction.clone().multiplyScalar(foundT));
    return { distance: foundT, toi: foundT / distance, ...approximateContact(moved, target) };
}

function sweepEscapingCapsuleMesh(query, target, direction, distance, steps, sweptBounds) {
    let best = null;
    for (const vertices of shapeTriangles(target)) {
        if (!sweptBounds.intersectsBox(new THREE.Box3().setFromPoints(vertices))) continue;
        const surface = { type: 'mesh', vertices, triangles: [[0, 1, 2]] };
        const hit = sweepShapeHit(query, surface, direction, distance, steps, {
            escapeInitialOverlap: true,
            // Each triangle is a surface, not a closed volume. Skip only its
            // own escaping contact and keep sweeping the rest of this proxy.
            overlap: capsule => capsuleTrianglesDistanceSq(capsule, [vertices])
                <= capsule.radius * capsule.radius + EPSILON
        });
        if (hit && (!best || hit.distance < best.distance)) best = hit;
    }
    return best;
}

function proxyDescriptor(value) {
    const descriptor = value && typeof value === 'object' ? value : {};
    const id = typeof descriptor.id === 'string' ? descriptor.id.trim() : '';
    if (!id) throw new Error('Spatial proxy requires a stable string id');
    const shape = cloneSpatialShape(descriptor.shape || descriptor);
    const transform = normalizeTransform(descriptor.transform || descriptor);
    const resolved = worldShape(shape, transform);
    return {
        id,
        enabled: descriptor.enabled !== false,
        trigger: descriptor.trigger === true || descriptor.sensor === true,
        layers: mask(descriptor.layers ?? descriptor.layer, 1),
        mask: mask(descriptor.mask, ALL_LAYERS),
        shape,
        transform,
        worldShape: resolved,
        aabb: shapeAABB(resolved),
        metadata: clonePlain({
            ...(descriptor.metadata || {}),
            ...(descriptor.entityId != null ? { entityId: String(descriptor.entityId) } : {}),
            ...(descriptor.componentId != null ? { componentId: String(descriptor.componentId) } : {}),
            ...(descriptor.ownerId != null ? { ownerId: String(descriptor.ownerId) } : {}),
            ...(descriptor.layerId != null ? { layerId: descriptor.layerId } : {})
        })
    };
}

function fillVector(target, key, value) {
    const existing = target[key];
    if (existing && typeof existing === 'object') {
        existing.x = value.x;
        existing.y = value.y;
        existing.z = value.z;
    } else {
        target[key] = { x: value.x, y: value.y, z: value.z };
    }
}

export class SpatialQueryService {
    constructor(options = {}) {
        this.maxProxies = Math.max(1, Math.min(
            SPATIAL_QUERY_LIMITS.maxProxies,
            Math.trunc(finite(options.maxProxies, SPATIAL_QUERY_LIMITS.maxProxies))));
        this.maxResults = Math.max(1, Math.min(
            SPATIAL_QUERY_LIMITS.maxResults,
            Math.trunc(finite(options.maxResults, SPATIAL_QUERY_LIMITS.maxResults))));
        this.maxCastSteps = Math.max(4, Math.min(
            SPATIAL_QUERY_LIMITS.maxCastSteps,
            Math.trunc(finite(options.maxCastSteps, SPATIAL_QUERY_LIMITS.maxCastSteps))));
        this.permissionFilter = typeof options.permissionFilter === 'function'
            ? options.permissionFilter : null;
        this.activeLayer = typeof options.activeLayer === 'function' ? options.activeLayer : null;
        this.proxies = new Map();
        this.owners = new Map();
        this.generation = 0;
    }

    registerProxy(ownerToken, descriptor) {
        if (ownerToken === null || ownerToken === undefined) {
            throw new Error('Spatial proxy requires an owner token');
        }
        const next = proxyDescriptor(descriptor);
        const existing = this.proxies.get(next.id);
        if (existing && existing.ownerToken !== ownerToken) {
            throw new Error(`Spatial proxy '${next.id}' belongs to another owner`);
        }
        if (!existing && this.proxies.size >= this.maxProxies) {
            throw new Error(`Spatial proxy budget exhausted (${this.maxProxies})`);
        }
        next.ownerToken = ownerToken;
        this.proxies.set(next.id, next);
        if (!this.owners.has(ownerToken)) this.owners.set(ownerToken, new Set());
        this.owners.get(ownerToken).add(next.id);
        this.generation++;
        return next.id;
    }

    updateProxy(ownerToken, id, patch = {}) {
        const existing = this.proxies.get(String(id));
        if (!existing || existing.ownerToken !== ownerToken) return false;
        const transformPatch = patch.transform && typeof patch.transform === 'object'
            ? patch.transform : {};
        this.registerProxy(ownerToken, {
            id: existing.id,
            shape: patch.shape || existing.shape,
            transform: {
                position: transformPatch.position || transformPatch.center
                    || patch.position || patch.center || existing.transform.position,
                rotation: transformPatch.rotation || transformPatch.quaternion
                    || patch.rotation || patch.quaternion || existing.transform.rotation,
                scale: transformPatch.scale || patch.scale || existing.transform.scale
            },
            enabled: patch.enabled ?? existing.enabled,
            trigger: patch.trigger ?? patch.sensor ?? existing.trigger,
            layers: patch.layers ?? patch.layer ?? existing.layers,
            mask: patch.mask ?? existing.mask,
            metadata: patch.metadata ? { ...existing.metadata, ...patch.metadata } : existing.metadata
        });
        return true;
    }

    // Solver fast path: move an owned proxy without re-normalizing its shape or
    // cloning metadata. Only the transform-derived world shape and AABB change.
    _moveProxy(ownerToken, id, transform) {
        const proxy = this.proxies.get(String(id));
        if (!proxy || proxy.ownerToken !== ownerToken) return false;
        const scale = transform.scale || proxy.transform.scale;
        const sx = Math.abs(scale.x) || 1;
        const sy = Math.abs(scale.y) || 1;
        const sz = Math.abs(scale.z) || 1;
        // Static and sleeping bodies still synchronize each fixed step. Keep
        // their world geometry (including mesh vertices) when nothing moved.
        if (proxy.transform.position.equals(transform.position)
            && proxy.transform.rotation.equals(transform.rotation)
            && proxy.transform.scale.x === sx && proxy.transform.scale.y === sy
            && proxy.transform.scale.z === sz) return true;
        proxy.transform.position.copy(transform.position);
        proxy.transform.rotation.copy(transform.rotation);
        proxy.transform.scale.set(sx, sy, sz);
        proxy.worldShape = worldShape(proxy.shape, proxy.transform);
        proxy.aabb = shapeAABB(proxy.worldShape, proxy.aabb);
        return true;
    }

    unregisterProxy(ownerToken, id) {
        const key = String(id);
        const existing = this.proxies.get(key);
        if (!existing || existing.ownerToken !== ownerToken) return false;
        this.proxies.delete(key);
        const owned = this.owners.get(ownerToken);
        owned?.delete(key);
        if (!owned?.size) this.owners.delete(ownerToken);
        this.generation++;
        return true;
    }

    unregisterOwner(ownerToken) {
        const owned = this.owners.get(ownerToken);
        if (!owned) return 0;
        let removed = 0;
        for (const id of [...owned]) removed += Number(this.unregisterProxy(ownerToken, id));
        return removed;
    }

    getProxy(id, options = null) {
        const proxy = this.proxies.get(String(id));
        if (!proxy) return null;
        if (options && !this._canAccess(proxy, options)) return null;
        return {
            id: proxy.id,
            enabled: proxy.enabled,
            trigger: proxy.trigger,
            layers: proxy.layers,
            mask: proxy.mask,
            metadata: clonePlain(proxy.metadata),
            position: {
                x: proxy.transform.position.x,
                y: proxy.transform.position.y,
                z: proxy.transform.position.z
            },
            rotation: {
                x: proxy.transform.rotation.x,
                y: proxy.transform.rotation.y,
                z: proxy.transform.rotation.z,
                w: proxy.transform.rotation.w
            },
            aabb: {
                min: { x: proxy.aabb.min.x, y: proxy.aabb.min.y, z: proxy.aabb.min.z },
                max: { x: proxy.aabb.max.x, y: proxy.aabb.max.y, z: proxy.aabb.max.z }
            }
        };
    }

    _canAccess(proxy, options) {
        if (options.activeLayerOnly !== false && this.activeLayer) {
            const active = this.activeLayer();
            if (proxy.metadata?.layerId != null
                && (active == null || String(proxy.metadata.layerId) !== String(active))) return false;
        }
        return !this.permissionFilter || this.permissionFilter(proxy.metadata, options) === true;
    }

    _filter(proxy, options) {
        if (!proxy.enabled) return false;
        const triggers = options.triggers || options.triggerPolicy || 'exclude';
        if (triggers === 'exclude' && proxy.trigger) return false;
        if (triggers === 'only' && !proxy.trigger) return false;
        const excluded = options.excludeProxyIds;
        if (excluded instanceof Set ? excluded.has(proxy.id) : Array.isArray(excluded) && excluded.includes(proxy.id)) {
            return false;
        }
        const queryLayers = mask(options.layers ?? options.layer, ALL_LAYERS);
        const queryMask = mask(options.mask, ALL_LAYERS);
        if ((queryLayers & proxy.mask) === 0 || (proxy.layers & queryMask) === 0) return false;
        if (!this._canAccess(proxy, options)) return false;
        return typeof options.predicate !== 'function'
            || options.predicate(clonePlain(proxy.metadata), proxy.id) === true;
    }

    _resultLimit(options) {
        return Math.max(0, Math.min(this.maxResults,
            Math.trunc(finite(options.maxResults, SPATIAL_QUERY_LIMITS.defaultResults))));
    }

    _writeResults(raw, options, out) {
        raw.sort((a, b) => a.distance - b.distance
            || (a.proxy.id < b.proxy.id ? -1 : a.proxy.id > b.proxy.id ? 1 : 0));
        const limit = Math.min(raw.length, this._resultLimit(options));
        out.length = limit;
        for (let index = 0; index < limit; index++) {
            const source = raw[index];
            const target = out[index] && typeof out[index] === 'object' ? out[index] : {};
            target.proxyId = source.proxy.id;
            target.distance = source.distance;
            target.toi = source.toi ?? source.distance;
            target.trigger = source.proxy.trigger;
            target.layers = source.proxy.layers;
            target.metadata = clonePlain(source.proxy.metadata);
            fillVector(target, 'point', source.point);
            fillVector(target, 'normal', source.normal);
            out[index] = target;
        }
        return out;
    }

    raycast(options = {}, out = []) {
        const origin = vector(options.origin);
        const direction = vector(options.direction, { x: 0, y: 0, z: -1 });
        const length = direction.length();
        if (length <= EPSILON) { out.length = 0; return out; }
        direction.multiplyScalar(1 / length);
        const maxDistance = Math.max(0, finite(options.maxDistance ?? options.distance, Infinity));
        const ray = new THREE.Ray(origin, direction);
        const hits = [];
        for (const proxy of this.proxies.values()) {
            if (!this._filter(proxy, options)) continue;
            const hit = rayShapeHit(ray, proxy.worldShape, maxDistance);
            if (hit) hits.push({ ...hit, proxy });
        }
        return this._writeResults(hits, options, out);
    }

    segmentCast(options = {}, out = []) {
        const start = vector(options.start || options.origin);
        const end = vector(options.end);
        const direction = end.clone().sub(start);
        const distance = direction.length();
        if (distance <= EPSILON) { out.length = 0; return out; }
        return this.raycast({ ...options, origin: start, direction, maxDistance: distance }, out);
    }

    _overlapShape(query, options, out) {
        const queryBounds = shapeAABB(query);
        const hits = [];
        for (const proxy of this.proxies.values()) {
            if (!this._filter(proxy, options) || !queryBounds.intersectsBox(proxy.aabb)) continue;
            if (!overlaps(query, proxy.worldShape)) continue;
            const contact = approximateContact(query, proxy.worldShape);
            hits.push({ distance: 0, ...contact, proxy });
        }
        return this._writeResults(hits, options, out);
    }

    overlapSphere(options = {}, out = []) {
        return this._overlapShape({
            type: 'sphere', center: vector(options.center || options.position || options.origin),
            radius: positive(options.radius, 0.5)
        }, options, out);
    }

    overlapCapsule(options = {}, out = []) {
        return this._overlapShape(this._queryCapsule(options), options, out);
    }

    overlapBox(options = {}, out = []) {
        return this._overlapShape(this._queryBox(options), options, out);
    }

    _queryCapsule(options) {
        if (options.a || options.b || options.start || options.end) {
            return {
                type: 'capsule',
                a: vector(options.a || options.start),
                b: vector(options.b || options.end),
                radius: positive(options.radius, 0.3)
            };
        }
        return worldShape(normalizeSpatialShape({
            type: 'capsule', radius: options.radius, halfHeight: options.halfHeight
        }), normalizeTransform(options));
    }

    _queryBox(options) {
        return worldShape(normalizeSpatialShape({
            type: 'box', halfExtents: options.halfExtents || options.halfSize,
            size: options.size
        }), normalizeTransform(options));
    }

    _castShape(query, options, out) {
        const direction = vector(options.direction, { x: 0, y: 0, z: -1 });
        const directionLength = direction.length();
        const distance = Math.max(0, finite(options.distance ?? options.maxDistance, directionLength));
        if (directionLength <= EPSILON || distance <= EPSILON) {
            return this._overlapShape(query, options, out);
        }
        direction.multiplyScalar(1 / directionLength);
        const queryBounds = shapeAABB(query);
        const diagonal = queryBounds.getSize(new THREE.Vector3()).length();
        const resolution = Math.max(0.01, Math.min(1, diagonal / 4));
        const steps = Math.min(this.maxCastSteps, Math.max(1, Math.ceil(distance / resolution)));
        const escapeInitialOverlap = options.initialOverlap === 'escape' && query.type === 'capsule';
        const sweptBounds = queryBounds.clone().union(queryBounds.clone().translate(
            direction.clone().multiplyScalar(distance)));
        const hits = [];
        for (const proxy of this.proxies.values()) {
            if (!this._filter(proxy, options)) continue;
            if (!sweptBounds.intersectsBox(proxy.aabb)) continue;
            const hit = escapeInitialOverlap && proxy.worldShape.type === 'mesh'
                && overlaps(query, proxy.worldShape)
                ? sweepEscapingCapsuleMesh(query, proxy.worldShape, direction, distance, steps, sweptBounds)
                : sweepShapeHit(query, proxy.worldShape, direction, distance, steps, { escapeInitialOverlap });
            if (hit) hits.push({ ...hit, proxy });
        }
        return this._writeResults(hits, options, out);
    }

    sphereCast(options = {}, out = []) {
        const query = {
            type: 'sphere', center: vector(options.center || options.position || options.origin),
            radius: positive(options.radius, 0.5)
        };
        return this._castShape(query, options, out);
    }

    capsuleCast(options = {}, out = []) {
        return this._castShape(this._queryCapsule(options), options, out);
    }

    boxCast(options = {}, out = []) {
        return this._castShape(this._queryBox(options), options, out);
    }

    clear() {
        const count = this.proxies.size;
        this.proxies.clear();
        this.owners.clear();
        if (count) this.generation++;
        return count;
    }
}

export const SpatialMath = Object.freeze({
    worldShape,
    shapeAABB,
    overlaps,
    approximateContact,
    vector,
    quaternion
});
