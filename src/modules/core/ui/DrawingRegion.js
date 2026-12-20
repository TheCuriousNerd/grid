// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import Clipper from 'clipper-lib';
import { MAX_STROKE_POINTS, normalizeStrokeData } from '../entities/default/StrokeEntity.js';

// Work in the drawing plane rather than rasterizing the viewport. The union
// of the actual pen ribbons has a hole for each bounded area of paper.
const UNIT = 10000;
const origin = {X:0,Y:0};

function faceAtOrigin(paths) {
    const union = new Clipper.Clipper();
    union.AddPaths(paths, Clipper.PolyType.ptSubject, true);
    const tree = new Clipper.PolyTree();
    const rule = Clipper.PolyFillType.pftNonZero;
    union.Execute(Clipper.ClipType.ctUnion, tree, rule, rule);
    let face = tree;
    while (true) {
        const next = face.Childs().find(node => Clipper.Clipper.PointInPolygon(origin, node.Contour()) === 1);
        if (!next) break;
        face = next;
    }
    return face === tree ? null : face;
}

function enclosedFace(paths) {
    const face = faceAtOrigin(paths);
    if (!face?.IsHole()) return null;
    return [face.Contour(), ...face.Childs().map(node => node.Contour())];
}

function projectStroke(entity, plane, tolerance, field = null) {
    const {points, breaks, width} = normalizeStrokeData(entity.data);
    const mesh = entity.mesh;
    const scale = new THREE.Vector3().setFromMatrixScale(mesh.matrixWorld);
    const radius = width * Math.max(scale.x,scale.y,scale.z) / 2;
    const paths = [];
    const bounds = new THREE.Box2();
    for (let i=0; i<points.length; i++) {
        if (!i || breaks.has(i)) paths.push([]);
        const point = points[i].applyMatrix4(mesh.matrixWorld).sub(plane.center).applyQuaternion(plane.rotation);
        if (Math.abs(point.z) > 0.001 || !(Math.abs(point.x) <= 100000 && Math.abs(point.y) <= 100000)) return null;
        bounds.expandByPoint(point);
        paths.at(-1).push({X:Math.round(point.x*UNIT), Y:Math.round(point.y*UNIT)});
    }
    if (field === 'strokeFill' || entity.data.strokeRegion) {
        // Nonzero winding keeps the holes in a composite fill empty.
        paths.forEach((path,i) => {
            if (Clipper.Clipper.Orientation(path) !== (i === 0)) path.reverse();
        });
        return {ribbons:paths};
    }
    // Let a pen lift land a couple of screen pixels short of the start
    // or a crossing. Only extend the caps, never the entire boundary.
    const caps = [];
    if (tolerance > 0 && !breaks.size && points.length>1 && !entity.fillMesh) {
        const cap = new Clipper.ClipperOffset(2, Math.max(1, radius*UNIT*0.035));
        cap.AddPaths([[paths[0][0]], [paths[0].at(-1)]], Clipper.JoinType.jtRound, Clipper.EndType.etOpenRound);
        cap.Execute(caps, Math.round((radius+tolerance)*UNIT));
    }
    const offset = new Clipper.ClipperOffset(2, Math.max(1, radius*UNIT*0.035));
    offset.AddPaths(paths, Clipper.JoinType.jtRound, Clipper.EndType.etOpenRound);
    const ribbons = [];
    // Allow two integer units of rounding at a shared ink/fill edge.
    offset.Execute(ribbons, Math.max(1,Math.round(radius*UNIT)) + (field ? 2 : 0));
    return {ribbons:ribbons.concat(caps), bounds:bounds.expandByScalar(radius), entity};
}

export function drawingRegion(strokes, ray, color, single, tolerance = 0) {
    const planes = [];
    let budget = 16384;
    for (const entity of strokes) {
        if (entity.data.strokeRegion || entity.data.parentDir) continue;
        const matrix = entity.mesh.matrixWorld;
        const normal = new THREE.Vector3(...entity.data.strokeNormal)
            .applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(matrix));
        const point = new THREE.Vector3(...entity.data.strokePoints[0]).applyMatrix4(matrix);
        const center = ray.intersectPlane(new THREE.Plane().setFromNormalAndCoplanarPoint(normal,point), new THREE.Vector3());
        if (!center) continue;
        let plane = planes.find(p => p.center.distanceTo(center)<0.001 && Math.abs(p.normal.dot(normal))>0.99999);
        if (!plane) {
            if (planes.length >= 64) return null;
            plane = {center, normal, strokes:[], rotation:new THREE.Quaternion().setFromUnitVectors(normal,new THREE.Vector3(0,0,1))};
            planes.push(plane);
        }
        budget -= entity.data.strokePoints.length;
        if (budget < 0) return null;
        plane.strokes.push(entity);
    }
    planes.sort((a,b)=>a.center.distanceToSquared(ray.origin)-b.center.distanceToSquared(ray.origin));
    for (const plane of planes) {
        const items = plane.strokes.map(entity=>projectStroke(entity,plane,tolerance)).filter(Boolean);
        const rings = enclosedFace(items.flatMap(item=>item.ribbons));
        if (!rings) continue;
        // Keep a simple shape's own fill attached when no other ink
        // subdivides it. Composite regions are independent drawing objects.
        const source = items.find(item=>item.entity===single);
        if (source && rings.length===1 && source.ribbons.length===2 &&
            !items.some(item=>item!==source && item.bounds.intersectsBox(source.bounds))) return null;
        const inverse = plane.rotation.clone().invert();
        const strokePoints = [], strokeBreaks = [];
        for (const ring of rings) {
            if (strokePoints.length) strokeBreaks.push(strokePoints.length);
            for (const {X,Y} of ring) {
                if (strokePoints.length >= MAX_STROKE_POINTS) return null;
                strokePoints.push(new THREE.Vector3(X/UNIT,Y/UNIT,0).applyQuaternion(inverse).toArray());
            }
        }
        return {name:'Fill', annotationKind:'drawing', color, strokeRegion:true, strokePoints, strokeBreaks,
            strokeNormal:plane.normal.toArray(), position:{...plane.center}, rotation:{x:0,y:0,z:0},
            scale:{x:1,y:1,z:1}, strokeWidth:0.005};
    }
    return null;
}

// A fill and an outline on the same object are separate paint targets.
// Union only ink of the clicked color, then keep the connected polygon
// containing the click. Independent islands inside a hole stay separate.
export function matchingInk(strokes, seed, field, point) {
    const original = seed.data[field] ?? (field === 'color' ? '#ffcc00' : null);
    const first = {id:seed.id, field, before:original};
    if (!original) return [first];
    const normal = new THREE.Vector3(...seed.data.strokeNormal)
        .applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(seed.mesh.matrixWorld));
    const anchor = new THREE.Vector3(...seed.data.strokePoints[0]).applyMatrix4(seed.mesh.matrixWorld);
    const center = new THREE.Plane().setFromNormalAndCoplanarPoint(normal,anchor).projectPoint(point,new THREE.Vector3());
    const plane = {center,rotation:new THREE.Quaternion().setFromUnitVectors(normal,new THREE.Vector3(0,0,1))};
    const parts = [];
    let budget = 16384;
    for (const entity of strokes) {
        const fields = entity.fillMesh?.visible ? ['color','strokeFill'] : ['color'];
        for (const key of fields) {
            const before = entity.data[key] ?? '#ffcc00';
            if (String(before).toLowerCase() !== String(original).toLowerCase()) continue;
            budget -= entity.data.strokePoints.length;
            if (budget < 0) return [first];
            const projection = projectStroke(entity,plane,0,key);
            if (projection?.ribbons.length) parts.push({id:entity.id,field:key,before,paths:projection.ribbons});
        }
    }
    if (parts.length < 2) return [first];
    const node = faceAtOrigin(parts.flatMap(part=>part.paths));
    if (!node || node.IsHole()) return [first];
    const contains = p => Clipper.Clipper.PointInPolygon(p,node.Contour()) !== 0 &&
        !node.Childs().some(hole => Clipper.Clipper.PointInPolygon(p,hole.Contour()) === 1);
    const edits = [first];
    for (const part of parts) {
        if (part.id === seed.id && part.field === field) continue;
        if (part.paths.some(path=>contains(path[0]))) {
            edits.push({id:part.id,field:part.field,before:part.before});
        }
    }
    return edits;
}
