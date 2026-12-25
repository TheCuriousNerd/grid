// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';

// Narrow-phase contact generation for the fixed-step solver.
//
// Inputs are the world shapes produced by SpatialMath.worldShape: spheres,
// capsules, oriented boxes, convex hulls, and static triangle meshes. Every
// contact carries its own normal pointing from shape A toward shape B, a point
// on each surface, and a signed separation (negative while penetrating).
// Pairs separated by less than `margin` still produce speculative contacts so
// the solver can stop fast bodies before they pass through thin colliders.

export const CONTACT_LIMITS = Object.freeze({
    maxPointsPerPair: 8,
    maxManifoldPoints: 4,
    maxMeshTriangles: 2048,
    maxEdgeDirections: 48,
    capsuleSearchSteps: 24
});

const EPSILON = 1e-9;
const FACE_PREFERENCE = 0.002;
const topologyCache = new WeakMap();

function contact(normal, pointA, pointB, separation) {
    return { normal, pointA, pointB, separation };
}

function flipContacts(contacts) {
    for (const entry of contacts) {
        entry.normal.negate();
        const pointA = entry.pointA;
        entry.pointA = entry.pointB;
        entry.pointB = pointA;
    }
    return contacts;
}

export function closestPointOnSegment(point, a, b, output = new THREE.Vector3()) {
    const x = b.x - a.x;
    const y = b.y - a.y;
    const z = b.z - a.z;
    const lengthSq = x * x + y * y + z * z;
    const t = lengthSq > EPSILON
        ? THREE.MathUtils.clamp(((point.x - a.x) * x + (point.y - a.y) * y
            + (point.z - a.z) * z) / lengthSq, 0, 1)
        : 0;
    return output.set(a.x + x * t, a.y + y * t, a.z + z * t);
}

function closestSegmentPoints(a0, a1, b0, b1) {
    const d1 = new THREE.Vector3().subVectors(a1, a0);
    const d2 = new THREE.Vector3().subVectors(b1, b0);
    const r = new THREE.Vector3().subVectors(a0, b0);
    const a = d1.dot(d1);
    const e = d2.dot(d2);
    const f = d2.dot(r);
    let s = 0;
    let t = 0;
    if (a <= EPSILON && e <= EPSILON) {
        return { a: a0.clone(), b: b0.clone() };
    }
    if (a <= EPSILON) {
        t = THREE.MathUtils.clamp(f / e, 0, 1);
    } else {
        const c = d1.dot(r);
        if (e <= EPSILON) {
            s = THREE.MathUtils.clamp(-c / a, 0, 1);
        } else {
            const b = d1.dot(d2);
            const denominator = a * e - b * b;
            s = denominator > EPSILON ? THREE.MathUtils.clamp((b * f - c * e) / denominator, 0, 1) : 0;
            t = (b * s + f) / e;
            if (t < 0) {
                t = 0;
                s = THREE.MathUtils.clamp(-c / a, 0, 1);
            } else if (t > 1) {
                t = 1;
                s = THREE.MathUtils.clamp((b - c) / a, 0, 1);
            }
        }
    }
    return {
        a: a0.clone().addScaledVector(d1, s),
        b: b0.clone().addScaledVector(d2, t)
    };
}

// ---------------------------------------------------------------------------
// Convex polyhedra (boxes, hulls, single mesh triangles)
// ---------------------------------------------------------------------------

const BOX_CORNERS = [];
for (let index = 0; index < 8; index++) {
    BOX_CORNERS.push([index & 1 ? 1 : -1, index & 2 ? 1 : -1, index & 4 ? 1 : -1]);
}

function orderedPolygon(indices, vertices, normal) {
    const center = new THREE.Vector3();
    for (const index of indices) center.add(vertices[index]);
    center.multiplyScalar(1 / indices.length);
    const u = vertices[indices[0]].clone().sub(center);
    if (u.lengthSq() <= EPSILON) u.set(1, 0, 0);
    u.normalize();
    const w = normal.clone().cross(u);
    return [...indices].sort((left, right) => {
        const a = vertices[left].clone().sub(center);
        const b = vertices[right].clone().sub(center);
        return Math.atan2(a.dot(w), a.dot(u)) - Math.atan2(b.dot(w), b.dot(u));
    });
}

function topologyFromPolygons(faces) {
    const edges = [];
    const seen = new Set();
    for (const face of faces) {
        for (let index = 0; index < face.length; index++) {
            const a = face[index];
            const b = face[(index + 1) % face.length];
            const key = a < b ? `${a}:${b}` : `${b}:${a}`;
            if (seen.has(key)) continue;
            seen.add(key);
            edges.push([a, b]);
        }
    }
    return { faces, edges };
}

const BOX_TOPOLOGY = (() => {
    const vertices = BOX_CORNERS.map(([x, y, z]) => new THREE.Vector3(x, y, z));
    const faces = [];
    for (let axis = 0; axis < 3; axis++) {
        for (const sign of [-1, 1]) {
            const normal = new THREE.Vector3();
            normal.setComponent(axis, sign);
            const indices = BOX_CORNERS
                .map((corner, index) => (corner[axis] === sign ? index : -1))
                .filter((index) => index >= 0);
            faces.push(orderedPolygon(indices, vertices, normal));
        }
    }
    return topologyFromPolygons(faces);
})();

const TRIANGLE_TOPOLOGY = Object.freeze({
    faces: [[0, 1, 2], [0, 2, 1]],
    edges: [[0, 1], [1, 2], [2, 0]]
});

// Coplanar hull triangles are merged into polygons once per authored shape so
// a flat cylinder cap clips as one face instead of a fan of slivers.
function convexTopology(shape) {
    const key = shape.triangles;
    const cached = key && topologyCache.get(key);
    if (cached && cached.vertexCount === shape.vertices.length) return cached;
    const vertices = shape.vertices;
    const centroid = new THREE.Vector3();
    for (const vertex of vertices) centroid.add(vertex);
    centroid.multiplyScalar(1 / Math.max(1, vertices.length));
    const groups = [];
    for (const [a, b, c] of shape.triangles) {
        const normal = new THREE.Vector3().subVectors(vertices[b], vertices[a])
            .cross(new THREE.Vector3().subVectors(vertices[c], vertices[a]));
        if (normal.lengthSq() <= EPSILON) continue;
        normal.normalize();
        const triangleCenter = vertices[a].clone().add(vertices[b]).add(vertices[c]).multiplyScalar(1 / 3);
        if (normal.dot(triangleCenter.sub(centroid)) < 0) normal.negate();
        const offset = normal.dot(vertices[a]);
        let group = groups.find((entry) => entry.normal.dot(normal) > 1 - 1e-6
            && Math.abs(entry.offset - offset) < 1e-5 * Math.max(1, Math.abs(offset)));
        if (!group) {
            group = { normal, offset, indices: new Set() };
            groups.push(group);
        }
        group.indices.add(a);
        group.indices.add(b);
        group.indices.add(c);
    }
    const faces = groups.map((group) => orderedPolygon([...group.indices], vertices, group.normal));
    const topology = { ...topologyFromPolygons(faces), vertexCount: vertices.length };
    if (key) topologyCache.set(key, topology);
    return topology;
}

function polyFace(vertices, indices) {
    // Newell's method keeps the normal stable for slightly non-planar input.
    const normal = new THREE.Vector3();
    for (let index = 0; index < indices.length; index++) {
        const current = vertices[indices[index]];
        const next = vertices[indices[(index + 1) % indices.length]];
        normal.x += (current.y - next.y) * (current.z + next.z);
        normal.y += (current.z - next.z) * (current.x + next.x);
        normal.z += (current.x - next.x) * (current.y + next.y);
    }
    if (normal.lengthSq() <= EPSILON) normal.set(0, 1, 0);
    normal.normalize();
    let offset = -Infinity;
    for (const index of indices) offset = Math.max(offset, normal.dot(vertices[index]));
    return { indices, normal, offset };
}

function buildPolyhedron(vertices, topology) {
    const faces = topology.faces.map((indices) => polyFace(vertices, indices));
    const edgeDirections = [];
    for (const [a, b] of topology.edges) {
        const direction = vertices[b].clone().sub(vertices[a]);
        if (direction.lengthSq() <= EPSILON) continue;
        direction.normalize();
        if (edgeDirections.some((entry) => Math.abs(entry.dot(direction)) > 1 - 1e-6)) continue;
        edgeDirections.push(direction);
        if (edgeDirections.length >= CONTACT_LIMITS.maxEdgeDirections) break;
    }
    const centroid = new THREE.Vector3();
    for (const vertex of vertices) centroid.add(vertex);
    centroid.multiplyScalar(1 / Math.max(1, vertices.length));
    return { vertices, faces, edges: topology.edges, edgeDirections, centroid };
}

export function boxPolyhedron(box) {
    const axes = [
        new THREE.Vector3(1, 0, 0).applyQuaternion(box.rotation),
        new THREE.Vector3(0, 1, 0).applyQuaternion(box.rotation),
        new THREE.Vector3(0, 0, 1).applyQuaternion(box.rotation)
    ];
    const vertices = BOX_CORNERS.map(([x, y, z]) => box.center.clone()
        .addScaledVector(axes[0], x * box.halfExtents.x)
        .addScaledVector(axes[1], y * box.halfExtents.y)
        .addScaledVector(axes[2], z * box.halfExtents.z));
    return buildPolyhedron(vertices, BOX_TOPOLOGY);
}

function convexPolyhedron(shape) {
    return buildPolyhedron(shape.vertices, convexTopology(shape));
}

function trianglePolyhedron(a, b, c) {
    return buildPolyhedron([a, b, c], TRIANGLE_TOPOLOGY);
}

function project(polyhedron, axis) {
    let min = Infinity;
    let max = -Infinity;
    for (const vertex of polyhedron.vertices) {
        const value = vertex.dot(axis);
        if (value < min) min = value;
        if (value > max) max = value;
    }
    return { min, max };
}

function faceQuery(reference, incident) {
    let best = { separation: -Infinity, face: null };
    for (const face of reference.faces) {
        let min = Infinity;
        for (const vertex of incident.vertices) min = Math.min(min, face.normal.dot(vertex));
        const separation = min - face.offset;
        if (separation > best.separation) best = { separation, face };
    }
    return best;
}

function edgeQuery(a, b) {
    let best = { separation: -Infinity, axis: null, directionA: null, directionB: null };
    for (const directionA of a.edgeDirections) {
        for (const directionB of b.edgeDirections) {
            const axis = directionA.clone().cross(directionB);
            const length = axis.length();
            if (length < 1e-5) continue;
            axis.multiplyScalar(1 / length);
            const projectedA = project(a, axis);
            const projectedB = project(b, axis);
            // The true separation along an unsigned axis is the larger of the
            // two orientations; keep the normal pointing from A toward B.
            const forward = projectedB.min - projectedA.max;
            const backward = projectedA.min - projectedB.max;
            const separation = Math.max(forward, backward);
            if (backward > forward) axis.negate();
            if (separation > best.separation) best = { separation, axis, directionA, directionB };
        }
    }
    return best;
}

function clipPolygon(points, planeNormal, planeOffset) {
    const output = [];
    for (let index = 0; index < points.length; index++) {
        const current = points[index];
        const next = points[(index + 1) % points.length];
        const currentDistance = planeNormal.dot(current) - planeOffset;
        const nextDistance = planeNormal.dot(next) - planeOffset;
        if (currentDistance <= 0) output.push(current);
        if ((currentDistance <= 0) !== (nextDistance <= 0)) {
            const t = currentDistance / (currentDistance - nextDistance);
            output.push(current.clone().lerp(next, t));
        }
    }
    return output;
}

function reduceManifold(points, maximum = CONTACT_LIMITS.maxManifoldPoints) {
    if (points.length <= maximum) return points;
    const chosen = [];
    let deepest = points[0];
    for (const entry of points) if (entry.separation < deepest.separation) deepest = entry;
    chosen.push(deepest);
    let far = null;
    let farDistance = -1;
    for (const entry of points) {
        const distance = entry.pointB.distanceToSquared(deepest.pointB);
        if (distance > farDistance) { far = entry; farDistance = distance; }
    }
    chosen.push(far);
    const area = (a, b, c) => new THREE.Vector3().subVectors(b.pointB, a.pointB)
        .cross(new THREE.Vector3().subVectors(c.pointB, a.pointB)).length();
    let third = null;
    let thirdArea = -1;
    for (const entry of points) {
        if (chosen.includes(entry)) continue;
        const value = area(chosen[0], chosen[1], entry);
        if (value > thirdArea) { third = entry; thirdArea = value; }
    }
    if (third) chosen.push(third);
    if (maximum >= 4 && chosen.length === 3) {
        let fourth = null;
        let fourthArea = 1e-9;
        const base = area(chosen[0], chosen[1], chosen[2]);
        for (const entry of points) {
            if (chosen.includes(entry)) continue;
            const value = area(chosen[0], chosen[1], entry) + area(chosen[1], chosen[2], entry)
                + area(chosen[2], chosen[0], entry) - base;
            if (value > fourthArea) { fourth = entry; fourthArea = value; }
        }
        if (fourth) chosen.push(fourth);
    }
    return chosen;
}

function faceContacts(reference, referenceFace, incident, margin, referenceIsA) {
    const normal = referenceFace.normal;
    let incidentFace = incident.faces[0];
    let minimum = Infinity;
    for (const face of incident.faces) {
        const value = face.normal.dot(normal);
        if (value < minimum) { minimum = value; incidentFace = face; }
    }
    let polygon = incidentFace.indices.map((index) => incident.vertices[index].clone());
    const referencePoints = referenceFace.indices.map((index) => reference.vertices[index]);
    for (let index = 0; index < referencePoints.length && polygon.length; index++) {
        const start = referencePoints[index];
        const end = referencePoints[(index + 1) % referencePoints.length];
        const side = new THREE.Vector3().subVectors(end, start).cross(normal);
        if (side.lengthSq() <= EPSILON) continue;
        side.normalize();
        polygon = clipPolygon(polygon, side, side.dot(start));
    }
    const points = [];
    for (const point of polygon) {
        const separation = normal.dot(point) - referenceFace.offset;
        if (separation > margin) continue;
        const onReference = point.clone().addScaledVector(normal, -separation);
        points.push(referenceIsA
            ? contact(normal.clone(), onReference, point.clone(), separation)
            : contact(normal.clone().negate(), point.clone(), onReference, separation));
    }
    if (!points.length) {
        // Degenerate clip (e.g. a sliver face): fall back to the deepest vertex.
        let deepest = null;
        let deepestSeparation = Infinity;
        for (const vertex of incident.vertices) {
            const separation = normal.dot(vertex) - referenceFace.offset;
            if (separation < deepestSeparation) { deepest = vertex; deepestSeparation = separation; }
        }
        if (deepest && deepestSeparation <= margin) {
            const onReference = deepest.clone().addScaledVector(normal, -deepestSeparation);
            points.push(referenceIsA
                ? contact(normal.clone(), onReference, deepest.clone(), deepestSeparation)
                : contact(normal.clone().negate(), deepest.clone(), onReference, deepestSeparation));
        }
    }
    return reduceManifold(points);
}

function supportingEdge(polyhedron, direction, axis, sign) {
    let best = null;
    let bestScore = -Infinity;
    for (const [a, b] of polyhedron.edges) {
        const start = polyhedron.vertices[a];
        const end = polyhedron.vertices[b];
        const edge = end.clone().sub(start);
        const length = edge.length();
        if (length <= EPSILON || Math.abs(edge.dot(direction) / length) < 1 - 1e-4) continue;
        const score = sign * (start.dot(axis) + end.dot(axis));
        if (score > bestScore) { bestScore = score; best = [start, end]; }
    }
    return best;
}

export function polyhedronContacts(a, b, margin) {
    const faceA = faceQuery(a, b);
    if (faceA.separation > margin) return [];
    const faceB = faceQuery(b, a);
    if (faceB.separation > margin) return [];
    const edge = edgeQuery(a, b);
    if (edge.separation > margin) return [];
    const bestFace = faceB.separation > faceA.separation + FACE_PREFERENCE ? faceB : faceA;
    if (edge.axis && edge.separation > bestFace.separation + FACE_PREFERENCE * 2) {
        const edgeA = supportingEdge(a, edge.directionA, edge.axis, 1);
        const edgeB = supportingEdge(b, edge.directionB, edge.axis, -1);
        if (edgeA && edgeB) {
            const closest = closestSegmentPoints(edgeA[0], edgeA[1], edgeB[0], edgeB[1]);
            const separation = closest.b.clone().sub(closest.a).dot(edge.axis);
            if (separation <= margin) return [contact(edge.axis.clone(), closest.a, closest.b, separation)];
            return [];
        }
    }
    return bestFace === faceA
        ? faceContacts(a, faceA.face, b, margin, true)
        : faceContacts(b, faceB.face, a, margin, false);
}

function closestPointOnPolygon(point, vertices, face) {
    const projected = point.clone().addScaledVector(face.normal, face.offset - face.normal.dot(point));
    let inside = true;
    for (let index = 0; index < face.indices.length; index++) {
        const start = vertices[face.indices[index]];
        const end = vertices[face.indices[(index + 1) % face.indices.length]];
        const side = new THREE.Vector3().subVectors(end, start).cross(face.normal);
        if (side.dot(projected) - side.dot(start) > 1e-9) { inside = false; break; }
    }
    if (inside) return projected;
    let best = null;
    let bestDistance = Infinity;
    for (let index = 0; index < face.indices.length; index++) {
        const candidate = closestPointOnSegment(point,
            vertices[face.indices[index]], vertices[face.indices[(index + 1) % face.indices.length]]);
        const distance = candidate.distanceToSquared(point);
        if (distance < bestDistance) { best = candidate; bestDistance = distance; }
    }
    return best;
}

/** Closest surface point, outward normal and signed distance from a point to a polyhedron. */
function pointPolyhedron(point, polyhedron, solid = true) {
    let deepestFace = null;
    let deepestDistance = -Infinity;
    for (const face of polyhedron.faces) {
        const distance = face.normal.dot(point) - face.offset;
        if (distance > deepestDistance) { deepestDistance = distance; deepestFace = face; }
    }
    if (solid && deepestDistance <= 0 && deepestFace) {
        return {
            point: point.clone().addScaledVector(deepestFace.normal, -deepestDistance),
            normal: deepestFace.normal.clone(),
            distance: deepestDistance
        };
    }
    let best = null;
    let bestDistance = Infinity;
    for (const face of polyhedron.faces) {
        if (solid && face.normal.dot(point) - face.offset < 0) continue;
        const candidate = closestPointOnPolygon(point, polyhedron.vertices, face);
        const distance = candidate.distanceToSquared(point);
        if (distance < bestDistance) { best = candidate; bestDistance = distance; }
    }
    if (!best) return null;
    const distance = Math.sqrt(bestDistance);
    const normal = point.clone().sub(best);
    if (distance > 1e-7) normal.multiplyScalar(1 / distance);
    else normal.copy(deepestFace?.normal || new THREE.Vector3(0, 1, 0));
    return { point: best, normal, distance };
}

function spherePolyhedron(center, radius, polyhedron, margin, solid = true) {
    const closest = pointPolyhedron(center, polyhedron, solid);
    if (!closest) return [];
    const separation = closest.distance - radius;
    if (separation > margin) return [];
    // Normal from the polyhedron (A) toward the sphere (B).
    return [contact(closest.normal.clone(), closest.point,
        center.clone().addScaledVector(closest.normal, -radius), separation)];
}

// Capsule search only needs a distance. Keep its dozens of samples out of
// the allocating surface-point/normal path used for the final contacts.
function polygonDistanceSquared(point, vertices, face) {
    const normal = face.normal;
    const offset = face.offset - normal.dot(point);
    const px = point.x + normal.x * offset;
    const py = point.y + normal.y * offset;
    const pz = point.z + normal.z * offset;
    let inside = true;
    for (let index = 0; index < face.indices.length; index++) {
        const a = vertices[face.indices[index]];
        const b = vertices[face.indices[(index + 1) % face.indices.length]];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dz = b.z - a.z;
        const sx = dy * normal.z - dz * normal.y;
        const sy = dz * normal.x - dx * normal.z;
        const sz = dx * normal.y - dy * normal.x;
        if (sx * px + sy * py + sz * pz - (sx * a.x + sy * a.y + sz * a.z) > 1e-9) {
            inside = false;
            break;
        }
    }
    if (inside) {
        const dx = px - point.x;
        const dy = py - point.y;
        const dz = pz - point.z;
        return dx * dx + dy * dy + dz * dz;
    }
    let best = Infinity;
    for (let index = 0; index < face.indices.length; index++) {
        const a = vertices[face.indices[index]];
        const b = vertices[face.indices[(index + 1) % face.indices.length]];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dz = b.z - a.z;
        const lengthSq = dx * dx + dy * dy + dz * dz;
        const t = lengthSq > EPSILON
            ? THREE.MathUtils.clamp(((point.x - a.x) * dx + (point.y - a.y) * dy
                + (point.z - a.z) * dz) / lengthSq, 0, 1) : 0;
        const x = a.x + dx * t - point.x;
        const y = a.y + dy * t - point.y;
        const z = a.z + dz * t - point.z;
        best = Math.min(best, x * x + y * y + z * z);
    }
    return best;
}

function signedDistance(point, polyhedron, solid) {
    if (!polyhedron.faces.length) return Infinity;
    let deepestDistance = -Infinity;
    for (const face of polyhedron.faces) {
        deepestDistance = Math.max(deepestDistance, face.normal.dot(point) - face.offset);
    }
    if (solid && deepestDistance <= 0) return deepestDistance;
    let best = Infinity;
    for (const face of polyhedron.faces) {
        if (solid && face.normal.dot(point) - face.offset < 0) continue;
        best = Math.min(best, polygonDistanceSquared(point, polyhedron.vertices, face));
    }
    return Math.sqrt(best);
}

function capsulePolyhedron(capsule, polyhedron, margin, solid = true) {
    const candidates = [capsule.a, capsule.b];
    // Distance from a convex set is convex along the segment, so a bounded
    // ternary search finds the deepest interior point (capsule across an edge).
    let lo = 0;
    let hi = 1;
    const samplePoint = new THREE.Vector3();
    const sample = (t) => signedDistance(samplePoint.copy(capsule.a).lerp(capsule.b, t), polyhedron, solid);
    for (let step = 0; step < CONTACT_LIMITS.capsuleSearchSteps; step++) {
        const third = (hi - lo) / 3;
        if (sample(lo + third) <= sample(hi - third)) hi -= third;
        else lo += third;
    }
    const middle = capsule.a.clone().lerp(capsule.b, (lo + hi) / 2);
    candidates.push(middle);
    const contacts = [];
    for (const point of candidates) {
        for (const entry of spherePolyhedron(point, capsule.radius, polyhedron, margin, solid)) {
            if (contacts.some((existing) => existing.pointB.distanceToSquared(entry.pointB)
                < (capsule.radius * 0.25) ** 2)) continue;
            contacts.push(entry);
        }
    }
    return contacts;
}

// ---------------------------------------------------------------------------
// Round shapes
// ---------------------------------------------------------------------------

function sphereSphere(centerA, radiusA, centerB, radiusB, margin) {
    const delta = centerB.clone().sub(centerA);
    const distance = delta.length();
    const separation = distance - radiusA - radiusB;
    if (separation > margin) return [];
    const normal = distance > 1e-7 ? delta.multiplyScalar(1 / distance) : new THREE.Vector3(0, 1, 0);
    return [contact(normal, centerA.clone().addScaledVector(normal, radiusA),
        centerB.clone().addScaledVector(normal, -radiusB), separation)];
}

function capsuleSphere(capsule, center, radius, margin) {
    const closest = closestPointOnSegment(center, capsule.a, capsule.b);
    return sphereSphere(closest, capsule.radius, center, radius, margin);
}

function capsuleCapsule(a, b, margin) {
    const axisA = new THREE.Vector3().subVectors(a.b, a.a);
    const axisB = new THREE.Vector3().subVectors(b.b, b.a);
    const lengthA = axisA.length();
    const lengthB = axisB.length();
    if (lengthA > 1e-6 && lengthB > 1e-6
        && Math.abs(axisA.dot(axisB) / (lengthA * lengthB)) > 0.995) {
        // Nearly parallel capsules lying side by side need two contacts or
        // they spin about the single closest point.
        const direction = axisA.clone().multiplyScalar(1 / lengthA);
        const project = (point) => point.clone().sub(a.a).dot(direction);
        const start = Math.max(0, Math.min(project(b.a), project(b.b)));
        const end = Math.min(lengthA, Math.max(project(b.a), project(b.b)));
        if (end - start > 1e-4) {
            const contacts = [];
            for (const t of [start, end]) {
                const onA = a.a.clone().addScaledVector(direction, t);
                const onB = closestPointOnSegment(onA, b.a, b.b);
                contacts.push(...sphereSphere(onA, a.radius, onB, b.radius, margin));
            }
            return contacts;
        }
    }
    const closest = closestSegmentPoints(a.a, a.b, b.a, b.b);
    return sphereSphere(closest.a, a.radius, closest.b, b.radius, margin);
}

// ---------------------------------------------------------------------------
// Static triangle meshes
// ---------------------------------------------------------------------------

function triangleIntersectsBounds(a, b, c, bounds) {
    return Math.max(a.x, b.x, c.x) >= bounds.min.x && Math.min(a.x, b.x, c.x) <= bounds.max.x
        && Math.max(a.y, b.y, c.y) >= bounds.min.y && Math.min(a.y, b.y, c.y) <= bounds.max.y
        && Math.max(a.z, b.z, c.z) >= bounds.min.z && Math.min(a.z, b.z, c.z) <= bounds.max.z;
}

function meshContacts(shape, mesh, bounds, margin, cache) {
    const contacts = [];
    const expanded = bounds.clone().expandByScalar(margin);
    let tested = 0;
    let polyhedron = null;
    for (const [ia, ib, ic] of mesh.triangles) {
        const a = mesh.vertices[ia];
        const b = mesh.vertices[ib];
        const c = mesh.vertices[ic];
        if (!triangleIntersectsBounds(a, b, c, expanded)) continue;
        if (++tested > CONTACT_LIMITS.maxMeshTriangles) break;
        const triangle = trianglePolyhedron(a, b, c);
        let found;
        if (shape.type === 'sphere') {
            found = spherePolyhedron(shape.center, shape.radius, triangle, margin, false);
        } else if (shape.type === 'capsule') {
            found = capsulePolyhedron(shape, triangle, margin, false);
        } else {
            // The moving shape is the same for every candidate triangle.
            polyhedron ||= polyhedronFor(shape, cache);
            found = flipContacts(polyhedronContacts(polyhedron, triangle, margin));
        }
        // Triangle contacts are generated mesh→shape; callers flip as needed.
        for (const entry of found) {
            if (contacts.some((existing) => existing.pointB.distanceToSquared(entry.pointB) < 1e-4
                && existing.normal.dot(entry.normal) > 0.98)) continue;
            contacts.push(entry);
        }
    }
    if (contacts.length <= CONTACT_LIMITS.maxPointsPerPair) return contacts;
    contacts.sort((left, right) => left.separation - right.separation);
    return contacts.slice(0, CONTACT_LIMITS.maxPointsPerPair);
}

function shapeBounds(shape) {
    const bounds = new THREE.Box3();
    if (shape.type === 'sphere') {
        return bounds.setFromCenterAndSize(shape.center,
            new THREE.Vector3(shape.radius * 2, shape.radius * 2, shape.radius * 2));
    }
    if (shape.type === 'capsule') {
        return bounds.setFromPoints([shape.a, shape.b]).expandByScalar(shape.radius);
    }
    if (shape.type === 'box') {
        const x = new THREE.Vector3(1, 0, 0).applyQuaternion(shape.rotation);
        const y = new THREE.Vector3(0, 1, 0).applyQuaternion(shape.rotation);
        const z = new THREE.Vector3(0, 0, 1).applyQuaternion(shape.rotation);
        const half = shape.halfExtents;
        const ex = Math.abs(x.x * half.x) + Math.abs(y.x * half.y) + Math.abs(z.x * half.z);
        const ey = Math.abs(x.y * half.x) + Math.abs(y.y * half.y) + Math.abs(z.y * half.z);
        const ez = Math.abs(x.z * half.x) + Math.abs(y.z * half.y) + Math.abs(z.z * half.z);
        bounds.min.set(shape.center.x - ex, shape.center.y - ey, shape.center.z - ez);
        bounds.max.set(shape.center.x + ex, shape.center.y + ey, shape.center.z + ez);
        // Rounded axis sums may differ from individual transformed corners
        // by a few ulps; culling must remain conservative at exact touching.
        return bounds.expandByScalar(EPSILON);
    }
    return bounds.setFromPoints(shape.vertices);
}

function polyhedronFor(shape, cache = null) {
    const cached = cache?.get(shape);
    if (cached) return cached;
    const polyhedron = shape.type === 'box' ? boxPolyhedron(shape)
        : shape.type === 'convex' ? convexPolyhedron(shape) : null;
    if (polyhedron) cache?.set(shape, polyhedron);
    return polyhedron;
}

// Project support points onto the nearer face. No horizontal extent or
// camera position enters the contact calculation.
function gridSlabContacts(shape, slab, margin, cache) {
    if (shape.type === 'grid-slab' || shape.type === 'mesh') return [];
    const bounds = shapeBounds(shape);
    const top = slab.top - bounds.min.y <= bounds.max.y - slab.bottom;
    const height = top ? slab.top : slab.bottom;
    const normal = new THREE.Vector3(0, top ? -1 : 1, 0);
    const points = shape.type === 'sphere' ? [shape.center]
        : shape.type === 'capsule' ? [shape.a, shape.b]
        : polyhedronFor(shape, cache).vertices;
    const contacts = [];
    for (const point of points) {
        const surface = point.clone().addScaledVector(normal, shape.radius || 0);
        const separation = (height - surface.y) * normal.y;
        if (separation <= margin) {
            contacts.push(contact(normal.clone(), surface, surface.clone().setY(height), separation));
        }
    }
    return reduceManifold(contacts);
}

/**
 * Generates contacts between two world shapes. Returned normals point from A
 * to B; separation is negative when the shapes overlap. An optional WeakMap
 * shares polyhedra across one detection pass; discard it before mutating shapes.
 */
export function generateContacts(shapeA, shapeB, margin = 0, cache = null) {
    const typeA = shapeA?.type;
    const typeB = shapeB?.type;
    if (!typeA || !typeB) return [];
    if (typeB === 'grid-slab') return gridSlabContacts(shapeA, shapeB, margin, cache);
    if (typeA === 'grid-slab') return flipContacts(gridSlabContacts(shapeB, shapeA, margin, cache));
    if (typeA === 'mesh' && typeB === 'mesh') return [];
    if (typeB === 'mesh') return flipContacts(meshContacts(shapeA, shapeB, shapeBounds(shapeA), margin, cache));
    if (typeA === 'mesh') return meshContacts(shapeB, shapeA, shapeBounds(shapeB), margin, cache);
    if (typeA === 'sphere' && typeB === 'sphere') {
        return sphereSphere(shapeA.center, shapeA.radius, shapeB.center, shapeB.radius, margin);
    }
    if (typeA === 'capsule' && typeB === 'sphere') return capsuleSphere(shapeA, shapeB.center, shapeB.radius, margin);
    if (typeA === 'sphere' && typeB === 'capsule') {
        return flipContacts(capsuleSphere(shapeB, shapeA.center, shapeA.radius, margin));
    }
    if (typeA === 'capsule' && typeB === 'capsule') return capsuleCapsule(shapeA, shapeB, margin);
    const polyA = polyhedronFor(shapeA, cache);
    const polyB = polyhedronFor(shapeB, cache);
    if (polyA && polyB) return polyhedronContacts(polyA, polyB, margin);
    if (polyA && typeB === 'sphere') return spherePolyhedron(shapeB.center, shapeB.radius, polyA, margin);
    if (polyB && typeA === 'sphere') {
        return flipContacts(spherePolyhedron(shapeA.center, shapeA.radius, polyB, margin));
    }
    if (polyA && typeB === 'capsule') return capsulePolyhedron(shapeB, polyA, margin);
    if (polyB && typeA === 'capsule') return flipContacts(capsulePolyhedron(shapeA, polyB, margin));
    return [];
}
