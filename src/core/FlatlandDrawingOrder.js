// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import Clipper from 'clipper-lib';

/** Saved creation rank of a drawing. Older drawings have none and read as 0. */
export function strokeOrder(value) {
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/** Rank for a drawing that should count as newer than every given entity. */
export function nextStrokeOrder(entities, previous = 0) {
    let order = strokeOrder(previous);
    for (const entity of entities || []) {
        if (entity?.type === 'core:stroke') order = Math.max(order, strokeOrder(entity.data?.strokeOrder));
    }
    return Math.min(Number.MAX_SAFE_INTEGER, order + 1);
}

/** Hidden itself, or through a parent or its layer. */
function isShown(object) {
    for (let node = object; node; node = node.parent) if (node.visible === false) return false;
    return true;
}

const isFilled = entity => entity.data?.strokeRegion === true || entity.fillMesh?.visible === true;

/**
 * Canvas stacking sorts by anchor Z, and a drawing's anchor is only the first
 * point the pen touched. Lift a drawing to the level of any older drawing whose
 * ink or fill it meets, so the direction of a stroke never hides it. Drawings
 * that do not meet, and all other objects, keep the ordinary rule.
 */
export class FlatlandDrawingOrder {
    constructor() {
        this.signature = [];
        this.lifted = new Map();
    }

    /** Each record is { entity, id, z, order }; raises z in place. */
    apply(records) {
        const strokes = records.filter(({ entity, z }) => entity.type === 'core:stroke'
            && Number.isFinite(z) && entity.mesh?.geometry?.getAttribute?.('position')
            // Hidden ink lifts nothing. Leaving it out of the signature also
            // measures again as soon as a drawing is hidden or shown.
            && isShown(entity.mesh));
        const signature = [];
        for (const { entity, id, z, order } of strokes) {
            signature.push(id, z, order, strokeOrder(entity.data.strokeOrder), entity.mesh.geometry.id,
                isFilled(entity), ...entity.mesh.matrixWorld.elements);
        }
        // This runs for every render; comparing outlines only when a drawing
        // appeared, moved or changed keeps a full canvas cheap.
        if (signature.length !== this.signature.length
            || signature.some((value, index) => value !== this.signature[index])) {
            this.signature = signature;
            this.lifted = this._measure(strokes);
        }
        for (const record of strokes) record.z = this.lifted.get(record.id) ?? record.z;
    }

    _measure(strokes) {
        const lifted = new Map();
        const items = strokes.map(record => {
            const { geometry, matrixWorld } = record.entity.mesh;
            if (!geometry.boundingBox) geometry.computeBoundingBox();
            return { ...record, own: record.z, rank: strokeOrder(record.entity.data.strokeOrder),
                box: geometry.boundingBox.clone().applyMatrix4(matrixWorld), shape: null };
        }).sort((a, b) => a.rank - b.rank);
        for (let i = 1; i < items.length; i++) {
            const item = items[i];
            for (let j = 0; j < i; j++) {
                const older = items[j];
                if (older.rank === item.rank || older.z <= item.z || older.order !== item.order
                    || !this._overlaps(older.box, item.box)
                    || !this._meet(older, item)) continue;
                item.z = older.z;
            }
            if (item.z !== item.own) lifted.set(item.id, item.z);
        }
        return lifted;
    }

    _overlaps(a, b) {
        return a.min.x <= b.max.x && a.max.x >= b.min.x && a.min.z <= b.max.z && a.max.z >= b.min.z;
    }

    // Boxes only rule pairs out; the drawn shapes decide. An empty outline does
    // not meet something that sits inside it, and parallel ink never meets.
    _meet(a, b) {
        a.shape ??= drawnShape(a.entity);
        b.shape ??= drawnShape(b.entity);
        const reach = a.shape.radius + b.shape.radius - TOUCH_SLACK;
        const near = b.shape.segments.filter(segment => this._overlaps(segment.box, a.box));
        return a.shape.segments.some(segment => this._overlaps(segment.box, b.box)
                && near.some(other => this._overlaps(segment.box, other.box)
                    && segmentDistance(segment, other) < reach))
            || this._covers(a, b) || this._covers(b, a) || fillsOverlap(a.shape, b.shape);
    }

    /** Whether a's visible fill reaches ink that never crosses its edge. */
    _covers(a, b) {
        if (!a.shape.rings.length) return false;
        const { min, max } = a.box;
        return b.shape.points.some(point => point.x >= min.x && point.x <= max.x
            && point.z >= min.z && point.z <= max.z && contains(a.shape.rings, point)
            && a.shape.segments.every(segment => pointDistance(point, segment) > TOUCH_SLACK));
    }
}

// A bucket fill ends where its surrounding ink begins. Sharing that edge is
// not an overlap, so ignore contact within coordinate rounding.
const TOUCH_SLACK = 0.001;

/** A drawing's ink and filled outline in world X/Z. */
function drawnShape(entity) {
    const { data, mesh } = entity;
    const region = data.strokeRegion === true;
    // A region's points are its edge; it has no pen line of its own.
    const radius = region ? 0 : (data.strokeWidth || 0.04) * mesh.matrixWorld.getMaxScaleOnAxis() / 2;
    const breaks = new Set(data.strokeBreaks || []);
    const paths = [];
    data.strokePoints.forEach((point, index) => {
        if (!index || breaks.has(index)) paths.push([]);
        const { x, z } = new THREE.Vector3(...point).applyMatrix4(mesh.matrixWorld);
        paths.at(-1).push({ x, z });
    });
    const segments = paths.flatMap(path => {
        const pairs = path.slice(1).map((end, index) => [path[index], end]);
        if (region) pairs.push([path.at(-1), path[0]]);
        return pairs.length ? pairs : [[path[0], path[0]]];
    }).map(([from, to]) => ({ from, to, box: {
        min: { x: Math.min(from.x, to.x) - radius, z: Math.min(from.z, to.z) - radius },
        max: { x: Math.max(from.x, to.x) + radius, z: Math.max(from.z, to.z) + radius }
    } }));
    return { radius, segments, points: paths.flat(), rings: isFilled(entity) ? paths : [] };
}

/**
 * Whether two fills share painted area. Edges alone cannot tell: fills snapped
 * to the same lines overlap without one edge crossing or one corner inside.
 */
function fillsOverlap(a, b) {
    if (!a.rings.length || !b.rings.length) return false;
    const scale = 10000;
    const { ctIntersection } = Clipper.ClipType, { ptSubject, ptClip } = Clipper.PolyType;
    const { pftEvenOdd } = Clipper.PolyFillType;
    const clipper = new Clipper.Clipper();
    for (const [{ rings }, type] of [[a, ptSubject], [b, ptClip]]) {
        clipper.AddPaths(rings.map(ring => ring.map(({ x, z }) =>
            ({ X: Math.round(x * scale), Y: Math.round(z * scale) }))), type, true);
    }
    const shared = [];
    clipper.Execute(ctIntersection, shared, pftEvenOdd, pftEvenOdd);
    // Holes come back with the opposite sign and subtract themselves.
    const area = Math.abs(shared.reduce((sum, path) => sum + Clipper.Clipper.Area(path), 0)) / scale ** 2;
    // Rounding along a shared edge leaves a sliver; allow for its whole length.
    const edge = ({ segments }) => segments.reduce((sum, { from, to }) =>
        sum + Math.hypot(to.x - from.x, to.z - from.z), 0);
    return area > TOUCH_SLACK * Math.min(edge(a), edge(b));
}

/** Even-odd test, so the holes of a composite fill stay empty. */
function contains(rings, { x, z }) {
    let inside = false;
    for (const ring of rings) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const a = ring[i], b = ring[j];
            if ((a.z > z) !== (b.z > z) && x < (b.x - a.x) * (z - a.z) / (b.z - a.z) + a.x) inside = !inside;
        }
    }
    return inside;
}

/** True when a's ends lie clearly on opposite sides of b's line. */
function straddles(a, b) {
    const dx = b.to.x - b.from.x, dz = b.to.z - b.from.z;
    const length = Math.hypot(dx, dz);
    if (!length) return false;
    const offset = point => (dx * (point.z - b.from.z) - dz * (point.x - b.from.x)) / length;
    const from = offset(a.from), to = offset(a.to);
    return Math.min(from, to) < -TOUCH_SLACK && Math.max(from, to) > TOUCH_SLACK;
}

function pointDistance(p, { from, to }) {
    const dx = to.x - from.x, dz = to.z - from.z;
    const length = dx * dx + dz * dz;
    const t = length ? Math.min(1, Math.max(0, ((p.x - from.x) * dx + (p.z - from.z) * dz) / length)) : 0;
    return Math.hypot(p.x - from.x - t * dx, p.z - from.z - t * dz);
}

// A real crossing counts even for two bucket fills, whose edges have no width
// and so leave no reach to compare a distance with.
function segmentDistance(a, b) {
    if (straddles(a, b) && straddles(b, a)) return -Infinity;
    return Math.min(pointDistance(a.from, b), pointDistance(a.to, b),
        pointDistance(b.from, a), pointDistance(b.to, a));
}
