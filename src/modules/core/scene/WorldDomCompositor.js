import * as THREE from 'three';

// Three renders Scene.background before either render list. Keeping the portal
// in the opaque list with an extremely early renderOrder makes it erase the
// background and claim depth before ordinary world geometry is drawn.
export const WORLD_DOM_PORTAL_RENDER_ORDER = -1_000_000_000;

const DEFAULT_WIDTH = 1;
const DEFAULT_HEIGHT = 1;
const DEFAULT_RADIUS = 0;
const ROUNDED_CORNER_SEGMENTS = 12;

function positiveDimension(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : fallback;
}
function roundedRadius(value, width, height, fallback = DEFAULT_RADIUS) {
    const number = Number(value);
    const radius = Number.isFinite(number) ? Math.max(0, number) : fallback;
    return Math.min(radius, width / 2, height / 2);
}

function roundedRectangleGeometry(width, height, radius) {
    const halfWidth = width / 2;
    const halfHeight = height / 2;
    const left = -halfWidth;
    const right = halfWidth;
    const bottom = -halfHeight;
    const top = halfHeight;
    const shape = new THREE.Shape();

    if (radius <= 0) {
        shape.moveTo(left, bottom);
        shape.lineTo(right, bottom);
        shape.lineTo(right, top);
        shape.lineTo(left, top);
        shape.closePath();
    } else {
        shape.moveTo(left + radius, bottom);
        shape.lineTo(right - radius, bottom);
        shape.quadraticCurveTo(right, bottom, right, bottom + radius);
        shape.lineTo(right, top - radius);
        shape.quadraticCurveTo(right, top, right - radius, top);
        shape.lineTo(left + radius, top);
        shape.quadraticCurveTo(left, top, left, top - radius);
        shape.lineTo(left, bottom + radius);
        shape.quadraticCurveTo(left, bottom, left + radius, bottom);
        shape.closePath();
    }

    const geometry = new THREE.ShapeGeometry(shape, ROUNDED_CORNER_SEGMENTS);
    geometry.name = 'grid-world-dom-portal-geometry';
    return geometry;
}

function createPortalMaterial() {
    const material = new THREE.ShaderMaterial({
        name: 'grid-world-dom-portal-material',
        vertexShader: /* glsl */`
            void main() {
                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            }
        `,
        fragmentShader: /* glsl */`
            void main() {
                gl_FragColor = vec4(0.0);
            }
        `,
        side: THREE.DoubleSide,
        blending: THREE.NoBlending,
        depthTest: true,
        depthWrite: true,
        colorWrite: true,
        transparent: false,
        toneMapped: false,
        fog: false
    });
    material.userData.gridWorldDomPortal = true;
    return material;
}

/**
 * Scene-owned transparent depth portals for DOM surfaces composited beneath
 * the WebGL canvas. Each surface owns only its rounded geometry; all surfaces
 * share one renderer-bound material.
 */
export class WorldDomCompositor {
    constructor(scene) {
        if (!scene?.add || !scene?.remove) {
            throw new TypeError('WorldDomCompositor requires a Three.js scene');
        }
        this.scene = scene;
        this.material = createPortalMaterial();
        this.records = new Set();
        this.destroyed = false;
        this.manuallySuspended = false;
        this.scopedSuspensions = 0;
    }

    get suspended() {
        return this.manuallySuspended || this.scopedSuspensions > 0;
    }

    get size() {
        return this.records.size;
    }

    /**
     * Create one portal surface. The supplied matrix is copied directly and
     * never decomposed, preserving shear and non-uniform parent transforms.
     */
    createSurface({
        matrix = null,
        width = DEFAULT_WIDTH,
        height = DEFAULT_HEIGHT,
        radius = DEFAULT_RADIUS,
        visible = true
    } = {}) {
        if (this.destroyed) return null;

        const normalizedWidth = positiveDimension(width, DEFAULT_WIDTH);
        const normalizedHeight = positiveDimension(height, DEFAULT_HEIGHT);
        const normalizedRadius = roundedRadius(
            radius,
            normalizedWidth,
            normalizedHeight
        );
        const geometry = roundedRectangleGeometry(
            normalizedWidth,
            normalizedHeight,
            normalizedRadius
        );
        const mesh = new THREE.Mesh(geometry, this.material);
        mesh.name = 'grid-world-dom-portal';
        mesh.matrixAutoUpdate = false;
        if (matrix?.elements?.length === 16) mesh.matrix.copy(matrix);
        mesh.matrixWorldNeedsUpdate = true;
        mesh.renderOrder = WORLD_DOM_PORTAL_RENDER_ORDER;
        mesh.frustumCulled = false;
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        mesh.layers.enableAll();
        mesh.raycast = () => {};
        mesh.userData.gridWorldDomPortal = true;

        const record = {
            mesh,
            geometry,
            width: normalizedWidth,
            height: normalizedHeight,
            radius: normalizedRadius,
            requestedVisible: visible !== false,
            destroyed: false,
            handle: null
        };

        const update = (patch = {}) => {
            if (record.destroyed || this.destroyed) return false;
            const nextWidth = Object.prototype.hasOwnProperty.call(patch, 'width')
                ? positiveDimension(patch.width, record.width)
                : record.width;
            const nextHeight = Object.prototype.hasOwnProperty.call(patch, 'height')
                ? positiveDimension(patch.height, record.height)
                : record.height;
            const radiusFallback = Math.min(record.radius, nextWidth / 2, nextHeight / 2);
            const nextRadius = Object.prototype.hasOwnProperty.call(patch, 'radius')
                ? roundedRadius(patch.radius, nextWidth, nextHeight, radiusFallback)
                : radiusFallback;

            if (nextWidth !== record.width || nextHeight !== record.height
                || nextRadius !== record.radius) {
                const nextGeometry = roundedRectangleGeometry(
                    nextWidth,
                    nextHeight,
                    nextRadius
                );
                const previousGeometry = record.geometry;
                record.geometry = nextGeometry;
                record.mesh.geometry = nextGeometry;
                record.width = nextWidth;
                record.height = nextHeight;
                record.radius = nextRadius;
                previousGeometry.dispose();
            }

            if (patch.matrix?.elements?.length === 16) {
                record.mesh.matrix.copy(patch.matrix);
                record.mesh.matrixWorldNeedsUpdate = true;
            }
            if (Object.prototype.hasOwnProperty.call(patch, 'visible')) {
                record.requestedVisible = patch.visible !== false;
            }
            this._syncRecordVisibility(record);
            return true;
        };

        const destroy = () => this._destroyRecord(record);
        const handle = {
            mesh,
            update,
            destroy,
            get width() { return record.width; },
            get height() { return record.height; },
            get radius() { return record.radius; },
            get visible() { return record.requestedVisible; },
            get destroyed() { return record.destroyed; }
        };
        record.handle = handle;
        this.records.add(record);
        this.scene.add(mesh);
        this._syncRecordVisibility(record);
        return handle;
    }

    /**
     * Set a durable suspension state, suitable for the renderer's XR state.
     * Requested per-surface visibility is retained and restored on resume.
     */
    setSuspended(suspended) {
        if (this.destroyed) return false;
        this.manuallySuspended = suspended === true;
        this._syncAllVisibility();
        return this.suspended;
    }

    /**
     * Begin a nestable scoped suspension, suitable for camera capture. The
     * returned release function is idempotent and safe to call after destroy.
     */
    suspend() {
        if (this.destroyed) return () => false;
        this.scopedSuspensions++;
        this._syncAllVisibility();
        let released = false;
        return () => {
            if (released || this.destroyed) return false;
            released = true;
            this.scopedSuspensions = Math.max(0, this.scopedSuspensions - 1);
            this._syncAllVisibility();
            return true;
        };
    }

    _syncRecordVisibility(record) {
        record.mesh.visible = !record.destroyed
            && !this.destroyed
            && !this.suspended
            && record.requestedVisible;
    }

    _syncAllVisibility() {
        for (const record of this.records) this._syncRecordVisibility(record);
    }

    _destroyRecord(record) {
        if (!record || record.destroyed) return false;
        record.destroyed = true;
        this.records.delete(record);
        record.mesh.visible = false;
        record.mesh.removeFromParent?.();
        record.geometry.dispose();
        return true;
    }

    destroy() {
        if (this.destroyed) return false;
        for (const record of [...this.records]) this._destroyRecord(record);
        this.destroyed = true;
        this.scopedSuspensions = 0;
        this.manuallySuspended = true;
        this.material.dispose();
        this.scene = null;
        return true;
    }
}
