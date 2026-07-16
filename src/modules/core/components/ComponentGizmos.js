import * as THREE from 'three';

const DEFAULT_GIZMO_OPACITY = 0.72;
const GIZMO_UP = new THREE.Vector3(0, 1, 0);
const GIZMO_UNIT_SCALE = new THREE.Vector3(1, 1, 1);
const GIZMO_IDENTITY_QUATERNION = new THREE.Quaternion();
const GIZMO_WORLD_MATRIX = new THREE.Matrix4();
const GIZMO_PARENT_INVERSE = new THREE.Matrix4();

function gizmoMaterial(color, opacity = DEFAULT_GIZMO_OPACITY) {
    return new THREE.LineBasicMaterial({
        color,
        transparent: opacity < 1,
        opacity,
        depthTest: false,
        depthWrite: false,
        toneMapped: false
    });
}

export function tagComponentGizmo(root, componentId) {
    root?.traverse?.((node) => {
        node.userData.componentGizmo = true;
        node.userData.componentId = componentId || null;
        node.userData.materialSurfaceIgnore = true;
        // Editor helpers are visual-only and must never become selection hits.
        node.raycast = () => {};
        // Keep selection boxes, Go To framing, and name-tag placement based on
        // authored object geometry rather than optional editor visualization.
        if (node.geometry) node.geometry.boundingBox = new THREE.Box3().makeEmpty();
        if (node.material) node.renderOrder = 1000;
    });
    return root;
}

export function disposeComponentGizmo(root) {
    if (!root) return;
    root.removeFromParent?.();
    const geometries = new Set();
    const materials = new Set();
    root.traverse?.((node) => {
        if (node.geometry) geometries.add(node.geometry);
        const assigned = Array.isArray(node.material) ? node.material : [node.material];
        for (const material of assigned) if (material) materials.add(material);
    });
    for (const geometry of geometries) geometry.dispose?.();
    for (const material of materials) material.dispose?.();
}

/**
 * Keep a visual-only helper in world units while retaining manager ownership
 * under the authored object. The explicit local matrix cancels every parent
 * transform (including non-uniform scale and shear), then reapplies only the
 * requested world position and orientation.
 */
export function syncComponentGizmoWorldTransform(root, parent, {
    position = null,
    quaternion = null
} = {}) {
    if (!root?.matrix?.isMatrix4 || !parent?.matrixWorld?.isMatrix4) return false;
    parent.updateWorldMatrix?.(true, false);
    if (Math.abs(parent.matrixWorld.determinant()) < 1e-12) {
        // A zero-scale host has no invertible frame in which to draw an
        // accurate world-space helper. Hide it until the transform recovers.
        root.visible = false;
        return false;
    }

    const worldPosition = position?.isVector3
        ? position
        : parent.getWorldPosition(new THREE.Vector3());
    const worldQuaternion = quaternion?.isQuaternion
        ? quaternion
        : GIZMO_IDENTITY_QUATERNION;
    GIZMO_WORLD_MATRIX.compose(worldPosition, worldQuaternion, GIZMO_UNIT_SCALE);
    GIZMO_PARENT_INVERSE.copy(parent.matrixWorld).invert();

    root.visible = true;
    root.matrixAutoUpdate = false;
    root.matrix.copy(GIZMO_PARENT_INVERSE).multiply(GIZMO_WORLD_MATRIX);
    root.matrixWorldNeedsUpdate = true;
    root.updateMatrixWorld?.(true);
    root.userData.componentGizmoWorldSpace = true;
    return true;
}

export function createWireBoxGizmo({
    width = 1,
    height = 1,
    depth = 1,
    color = 0x22d3ee,
    opacity = DEFAULT_GIZMO_OPACITY,
    componentId = null
} = {}) {
    const source = new THREE.BoxGeometry(
        Math.max(0.001, width),
        Math.max(0.001, height),
        Math.max(0.001, depth)
    );
    const geometry = new THREE.EdgesGeometry(source);
    source.dispose();
    return tagComponentGizmo(
        new THREE.LineSegments(geometry, gizmoMaterial(color, opacity)),
        componentId
    );
}

export function createWireSphereGizmo({
    radius = 1,
    color = 0x22d3ee,
    opacity = DEFAULT_GIZMO_OPACITY,
    componentId = null
} = {}) {
    const source = new THREE.SphereGeometry(Math.max(0.001, radius), 20, 12);
    const geometry = new THREE.WireframeGeometry(source);
    source.dispose();
    return tagComponentGizmo(
        new THREE.LineSegments(geometry, gizmoMaterial(color, opacity)),
        componentId
    );
}

export function createDirectionGizmo({
    direction = new THREE.Vector3(0, 1, 0),
    length = 2,
    angle = null,
    unbounded = false,
    color = 0xfacc15,
    opacity = DEFAULT_GIZMO_OPACITY,
    componentId = null
} = {}) {
    const normalizedDirection = direction.clone();
    if (normalizedDirection.lengthSq() < 1e-8) normalizedDirection.set(0, 1, 0);
    normalizedDirection.normalize();
    const safeLength = Math.max(0.05, Number(length) || 2);
    const numericAngle = Number(angle);
    const hasAngle = Number.isFinite(numericAngle) && numericAngle > 0;
    const radians = hasAngle
        ? THREE.MathUtils.clamp(numericAngle, 0.001, Math.PI)
        : null;
    const spherical = !unbounded && radians !== null && radians >= Math.PI - 1e-5;
    const root = new THREE.Group();
    // A 180-degree spread has no preferred axis. Omitting the arrow keeps a
    // spherical emitter from looking directionally biased.
    if (!spherical) {
        const arrow = new THREE.ArrowHelper(
            normalizedDirection,
            new THREE.Vector3(),
            safeLength,
            color,
            Math.min(safeLength * 0.24, 0.35),
            Math.min(safeLength * 0.12, 0.18)
        );
        // Three.js shares ArrowHelper geometry globally. Clone it so disposing
        // one component helper cannot invalidate arrows owned by another.
        arrow.line.geometry = arrow.line.geometry.clone();
        arrow.cone.geometry = arrow.cone.geometry.clone();
        for (const material of [arrow.line?.material, arrow.cone?.material]) {
            if (!material) continue;
            material.transparent = opacity < 1;
            material.opacity = opacity;
            material.depthTest = false;
            material.depthWrite = false;
            material.toneMapped = false;
        }
        root.add(arrow);
    }

    if (radians !== null) {
        let geometry;
        if (spherical) {
            const source = new THREE.SphereGeometry(safeLength, 20, 12);
            geometry = new THREE.WireframeGeometry(source);
            source.dispose();
        } else {
            const positions = [];
            const radialSegments = 32;
            const raySegments = 8;
            const pointAt = (theta, azimuth) => new THREE.Vector3(
                Math.sin(theta) * Math.cos(azimuth) * safeLength,
                Math.cos(theta) * safeLength,
                Math.sin(theta) * Math.sin(azimuth) * safeLength
            );
            const segment = (from, to) => {
                positions.push(from.x, from.y, from.z, to.x, to.y, to.z);
            };
            const origin = new THREE.Vector3();

            // Straight boundary rays describe the emission cone. An unbounded
            // light deliberately stops here: no ring or range shell implies a
            // finite cutoff that the runtime does not actually have.
            for (let index = 0; index < raySegments; index++) {
                const azimuth = index / raySegments * Math.PI * 2;
                segment(origin, pointAt(radians, azimuth));
            }

            if (!unbounded) {
                // Draw the spherical cutoff surface at the authored travel or
                // light distance. Unlike tan-based cone geometry, this remains
                // meaningful beyond 90 degrees and reaches behind the emitter.
                for (let latitude = 1; latitude <= 4; latitude++) {
                    const theta = radians * latitude / 4;
                    if (Math.abs(Math.sin(theta)) < 1e-6) continue;
                    for (let index = 0; index < radialSegments; index++) {
                        const first = index / radialSegments * Math.PI * 2;
                        const second = (index + 1) / radialSegments * Math.PI * 2;
                        segment(pointAt(theta, first), pointAt(theta, second));
                    }
                }
                for (let ray = 0; ray < raySegments; ray++) {
                    const azimuth = ray / raySegments * Math.PI * 2;
                    let previous = pointAt(0, azimuth);
                    for (let step = 1; step <= 12; step++) {
                        const next = pointAt(radians * step / 12, azimuth);
                        segment(previous, next);
                        previous = next;
                    }
                }
            }
            geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
        }

        const extent = new THREE.LineSegments(
            geometry,
            gizmoMaterial(color, opacity * 0.72)
        );
        extent.name = 'grid-component-angular-extent';
        extent.userData.componentGizmoAngle = radians;
        extent.userData.componentGizmoShape = spherical
            ? 'sphere'
            : (unbounded ? 'open-angle' : 'solid-angle');
        extent.quaternion.setFromUnitVectors(GIZMO_UP, normalizedDirection);
        root.add(extent);
    }

    const tagged = tagComponentGizmo(root, componentId);
    tagged.userData.componentGizmoAngle = radians;
    tagged.userData.componentGizmoUnbounded = unbounded === true;
    tagged.userData.componentGizmoShape = spherical
        ? 'sphere'
        : (radians === null ? 'direction' : (unbounded ? 'open-angle' : 'solid-angle'));
    return tagged;
}
