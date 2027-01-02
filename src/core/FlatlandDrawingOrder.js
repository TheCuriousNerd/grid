// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';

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
            && Number.isFinite(z) && entity.mesh?.geometry?.getAttribute?.('position'));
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
                box: geometry.boundingBox.clone().applyMatrix4(matrixWorld), ink: null };
        }).sort((a, b) => a.rank - b.rank);
        for (let i = 1; i < items.length; i++) {
            const item = items[i];
            for (let j = 0; j < i; j++) {
                const older = items[j];
                if (older.rank === item.rank || older.z <= item.z || older.order !== item.order
                    || !this._overlaps(older.box, item.box)
                    || !this._meets(older, item.box) || !this._meets(item, older.box)) continue;
                item.z = older.z;
            }
            if (item.z !== item.own) lifted.set(item.id, item.z);
        }
        return lifted;
    }

    _overlaps(a, b) {
        return a.min.x <= b.max.x && a.max.x >= b.min.x && a.min.z <= b.max.z && a.max.z >= b.min.z;
    }

    // An empty outline does not meet something that only sits inside it.
    _meets(item, box) {
        if (isFilled(item.entity)) return true;
        item.ink ??= this._segments(item.entity);
        return item.ink.some(segment => this._overlaps(segment, box));
    }

    _segments({ data, mesh }) {
        const points = data.strokePoints.map(point => new THREE.Vector3(...point).applyMatrix4(mesh.matrixWorld));
        const breaks = new Set(data.strokeBreaks || []);
        const radius = (data.strokeWidth || 0.04) * mesh.matrixWorld.getMaxScaleOnAxis() / 2;
        return points.map((point, index) => {
            const box = new THREE.Box3().setFromPoints(
                index && !breaks.has(index) ? [points[index - 1], point] : [point]);
            return box.expandByScalar(radius);
        });
    }
}
