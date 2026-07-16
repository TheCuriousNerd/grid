import * as THREE from 'three';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';

export const SELECTION_BOX_LINE_WIDTH = 3;

// Corner order: lower face, then upper face. Each pair describes one of the
// twelve edges of an axis-aligned bounding box.
const BOX_EDGES = Object.freeze([
    [0, 1], [1, 2], [2, 3], [3, 0],
    [4, 5], [5, 6], [6, 7], [7, 4],
    [0, 4], [1, 5], [2, 6], [3, 7]
]);

/**
 * A BoxHelper-compatible outline with a reliable width in screen pixels.
 * WebGL ignores LineBasicMaterial.linewidth on most platforms, so selection
 * outlines use Three's screen-space line implementation instead.
 */
export class SelectionBoxHelper extends LineSegments2 {
    constructor(object, color = 0x44aaff, { lineWidth = SELECTION_BOX_LINE_WIDTH } = {}) {
        const geometry = new LineSegmentsGeometry();
        geometry.setPositions(new Float32Array(BOX_EDGES.length * 6));
        geometry.instanceCount = BOX_EDGES.length;

        const material = new LineMaterial({
            color,
            linewidth: lineWidth,
            depthTest: false,
            depthWrite: false,
            toneMapped: false
        });

        super(geometry, material);

        this.type = 'SelectionBoxHelper';
        this.object = object;
        this.box = new THREE.Box3();
        this.corners = Array.from({ length: 8 }, () => new THREE.Vector3());
        this.matrixAutoUpdate = false;
        this.frustumCulled = false;
        this.renderOrder = 1000;
        this.update();
    }

    onBeforeRender(renderer) {
        // getSize() returns CSS pixels, keeping linewidth visually consistent
        // across standard and high-density displays.
        renderer?.getSize?.(this.material.resolution);
    }

    update() {
        if (!this.object) {
            this.visible = false;
            return;
        }

        this.object.updateWorldMatrix?.(true, true);
        this.box.setFromObject(this.object);
        if (this.box.isEmpty()) {
            this.visible = false;
            return;
        }

        const { min, max } = this.box;
        this.corners[0].set(min.x, min.y, min.z);
        this.corners[1].set(max.x, min.y, min.z);
        this.corners[2].set(max.x, min.y, max.z);
        this.corners[3].set(min.x, min.y, max.z);
        this.corners[4].set(min.x, max.y, min.z);
        this.corners[5].set(max.x, max.y, min.z);
        this.corners[6].set(max.x, max.y, max.z);
        this.corners[7].set(min.x, max.y, max.z);

        const instanceBuffer = this.geometry.attributes.instanceStart.data;
        const positions = instanceBuffer.array;
        let offset = 0;
        for (const [startIndex, endIndex] of BOX_EDGES) {
            const start = this.corners[startIndex];
            const end = this.corners[endIndex];
            positions[offset++] = start.x;
            positions[offset++] = start.y;
            positions[offset++] = start.z;
            positions[offset++] = end.x;
            positions[offset++] = end.y;
            positions[offset++] = end.z;
        }
        instanceBuffer.needsUpdate = true;
        this.visible = true;
    }

    // Selection chrome should never become a raycast target itself.
    raycast() {}

    dispose() {
        this.geometry.dispose();
        this.material.dispose();
    }
}
