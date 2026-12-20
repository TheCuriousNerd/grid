// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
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

/**
 * Grid yaw is the camera's Y Euler in radians, so a yaw of 0 faces -Z. Helpers
 * that draw an arrival or facing direction share this one conversion.
 */
export function forwardFromYawDegrees(yaw = 0) {
    const radians = THREE.MathUtils.degToRad(Number(yaw) || 0);
    return new THREE.Vector3(-Math.sin(radians), 0, -Math.cos(radians));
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

/**
 * Shared editor-helper lifecycle. A component gives it a builder and, when the
 * helper must stay in world units under a scaled or sheared host, a placement
 * resolver; the controller owns visibility, attachment, disposal, and re-sync.
 *
 * Visibility is deliberately two-sourced: an authored `showGizmo` property for
 * a helper the author wants pinned on, and editor focus so opening a component
 * card shows what that component occupies without editing the object at all.
 */
export function createComponentGizmoController(context, {
    property = 'showGizmo',
    build,
    resolve = null,
    visibility = null,
    // Space-target components have no object mesh and pass the scene root, whose
    // frame is already world space, so they usually need no placement resolver.
    host = () => context?.object?.mesh || null
} = {}) {
    let gizmo = null;

    const clear = () => {
        disposeComponentGizmo(gizmo);
        gizmo = null;
    };

    const sync = () => {
        const parent = host();
        if (!gizmo || !parent || typeof resolve !== 'function') return;
        const placement = resolve();
        if (!placement) return;
        syncComponentGizmoWorldTransform(gizmo, parent, placement);
    };

    const refresh = () => {
        clear();
        const parent = host();
        const component = context?.getComponent?.() || null;
        const properties = component?.properties || {};
        if (!parent?.add) return null;
        const override = visibility?.();
        if (context?.isEditorFocused?.() !== true
            && (typeof override === 'boolean' ? !override : properties[property] !== true)) return null;
        let built = null;
        try {
            built = build?.({ properties, component, componentId: component?.id || null });
        } catch {
            // A helper is never worth failing a component runtime over.
            built = null;
        }
        if (!built) return null;
        gizmo = tagComponentGizmo(built, component?.id || null);
        parent.add(gizmo);
        sync();
        return gizmo;
    };

    return {
        refresh,
        sync,
        destroy: clear,
        get current() { return gizmo; }
    };
}

function linesGizmo(positions, color, opacity, componentId) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    return tagComponentGizmo(
        new THREE.LineSegments(geometry, gizmoMaterial(color, opacity)),
        componentId
    );
}

function pushSegment(positions, from, to) {
    positions.push(from.x, from.y, from.z, to.x, to.y, to.z);
}

/**
 * Build an arrow whose geometry is safe to dispose. Three.js shares ArrowHelper
 * geometry globally, so every helper clones it before a component owns it.
 */
function ownedArrow(direction, origin, length, color, opacity) {
    const arrow = new THREE.ArrowHelper(
        direction,
        origin,
        length,
        color,
        Math.min(length * 0.24, 0.35),
        Math.min(length * 0.12, 0.18)
    );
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
    return arrow;
}

/**
 * A rectangle on the local XY plane, matching how Three.js orients RectAreaLight
 * and how Grid authors flat surfaces. The optional normal arrow shows which face
 * is the emitting or front side; callers pass the axis because Three.js area
 * lights emit along -Z while ordinary authored surfaces face +Z.
 */
export function createWireRectGizmo({
    width = 1,
    height = 1,
    normalLength = 0,
    normalDirection = new THREE.Vector3(0, 0, 1),
    color = 0x22d3ee,
    opacity = DEFAULT_GIZMO_OPACITY,
    componentId = null
} = {}) {
    const halfWidth = Math.max(0.0005, width / 2);
    const halfHeight = Math.max(0.0005, height / 2);
    const corners = [
        new THREE.Vector3(-halfWidth, -halfHeight, 0),
        new THREE.Vector3(halfWidth, -halfHeight, 0),
        new THREE.Vector3(halfWidth, halfHeight, 0),
        new THREE.Vector3(-halfWidth, halfHeight, 0)
    ];
    const positions = [];
    for (let index = 0; index < corners.length; index++) {
        pushSegment(positions, corners[index], corners[(index + 1) % corners.length]);
    }
    const root = new THREE.Group();
    root.add(linesGizmo(positions, color, opacity, componentId));
    const arrowLength = Number(normalLength) || 0;
    const axis = normalDirection?.isVector3 && normalDirection.lengthSq() > 1e-8
        ? normalDirection.clone().normalize()
        : new THREE.Vector3(0, 0, 1);
    if (arrowLength > 0) {
        root.add(ownedArrow(axis, new THREE.Vector3(), arrowLength, color, opacity));
    }
    return tagComponentGizmo(root, componentId);
}

/**
 * A polyline through authored points with a small cross at each one. Used for
 * animation paths and for the link between an attached object and its parent.
 */
export function createPathGizmo({
    points = [],
    closed = false,
    markerSize = 0.08,
    color = 0x22d3ee,
    opacity = DEFAULT_GIZMO_OPACITY,
    componentId = null
} = {}) {
    const usable = points.filter((point) => point?.isVector3);
    const positions = [];
    for (let index = 0; index + 1 < usable.length; index++) {
        pushSegment(positions, usable[index], usable[index + 1]);
    }
    if (closed && usable.length > 2) {
        pushSegment(positions, usable[usable.length - 1], usable[0]);
    }
    const marker = Math.max(0, Number(markerSize) || 0);
    if (marker > 0) {
        for (const point of usable) {
            for (const axis of [
                new THREE.Vector3(marker, 0, 0),
                new THREE.Vector3(0, marker, 0),
                new THREE.Vector3(0, 0, marker)
            ]) {
                pushSegment(
                    positions,
                    point.clone().sub(axis),
                    point.clone().add(axis)
                );
            }
        }
    }
    // An empty attribute still produces a valid, drawable, disposable object,
    // so a path with fewer than two points does not need a separate code path.
    return linesGizmo(positions, color, opacity, componentId);
}

/**
 * A spawn/arrival marker: a ground ring the user lands on, a standing-height
 * post so the scale reads at a glance, and an arrow for the facing direction.
 */
export function createPoseMarkerGizmo({
    radius = 0.5,
    height = 1.7,
    forward = null,
    color = 0x4ade80,
    opacity = DEFAULT_GIZMO_OPACITY,
    componentId = null
} = {}) {
    const safeRadius = Math.max(0.02, Number(radius) || 0.5);
    const safeHeight = Math.max(0, Number(height) || 0);
    const positions = [];
    const segments = 32;
    for (let index = 0; index < segments; index++) {
        const first = index / segments * Math.PI * 2;
        const second = (index + 1) / segments * Math.PI * 2;
        pushSegment(
            positions,
            new THREE.Vector3(Math.cos(first) * safeRadius, 0, Math.sin(first) * safeRadius),
            new THREE.Vector3(Math.cos(second) * safeRadius, 0, Math.sin(second) * safeRadius)
        );
    }
    if (safeHeight > 0) {
        pushSegment(positions, new THREE.Vector3(), new THREE.Vector3(0, safeHeight, 0));
    }
    const root = new THREE.Group();
    root.add(linesGizmo(positions, color, opacity, componentId));
    const facing = forward?.isVector3 ? forward.clone() : null;
    if (facing && facing.lengthSq() > 1e-8) {
        root.add(ownedArrow(
            facing.normalize(),
            new THREE.Vector3(0, Math.min(safeHeight, 0.05), 0),
            Math.max(0.3, safeRadius * 2),
            color,
            opacity
        ));
    }
    return tagComponentGizmo(root, componentId);
}

/**
 * A camera frustum drawn down -Z in Three.js camera convention. `maxDistance`
 * bounds the drawn far plane: authored far planes reach 1,000,000 units, and a
 * helper at that scale is unreadable and swamps the rest of the scene.
 */
export function createFrustumGizmo({
    projection = 'perspective',
    fieldOfView = 60,
    aspect = 16 / 9,
    near = 0.1,
    far = 100,
    orthographicSize = 5,
    maxDistance = 25,
    color = 0x22d3ee,
    opacity = DEFAULT_GIZMO_OPACITY,
    componentId = null
} = {}) {
    const safeNear = Math.max(0.001, Number(near) || 0.001);
    const drawnFar = Math.max(
        safeNear + 0.01,
        Math.min(Math.max(safeNear, Number(far) || 1), Math.max(safeNear + 0.01, maxDistance))
    );
    const safeAspect = Math.max(0.01, Number(aspect) || 1);
    const extentAt = (distance) => {
        if (projection === 'orthographic') {
            const halfHeight = Math.max(0.001, (Number(orthographicSize) || 1) / 2);
            return { halfWidth: halfHeight * safeAspect, halfHeight };
        }
        const halfHeight = Math.tan(
            THREE.MathUtils.degToRad(
                THREE.MathUtils.clamp(Number(fieldOfView) || 60, 1, 179)
            ) / 2
        ) * distance;
        return { halfWidth: halfHeight * safeAspect, halfHeight };
    };
    const cornersAt = (distance) => {
        const { halfWidth, halfHeight } = extentAt(distance);
        return [
            new THREE.Vector3(-halfWidth, -halfHeight, -distance),
            new THREE.Vector3(halfWidth, -halfHeight, -distance),
            new THREE.Vector3(halfWidth, halfHeight, -distance),
            new THREE.Vector3(-halfWidth, halfHeight, -distance)
        ];
    };

    const nearCorners = cornersAt(safeNear);
    const farCorners = cornersAt(drawnFar);
    const positions = [];
    for (let index = 0; index < 4; index++) {
        pushSegment(positions, nearCorners[index], nearCorners[(index + 1) % 4]);
        pushSegment(positions, farCorners[index], farCorners[(index + 1) % 4]);
        pushSegment(positions, nearCorners[index], farCorners[index]);
    }
    // A peak above the near plane marks which way is up through the lens.
    const { halfWidth, halfHeight } = extentAt(safeNear);
    const peak = new THREE.Vector3(0, halfHeight * 1.5, -safeNear);
    pushSegment(positions, new THREE.Vector3(-halfWidth, halfHeight, -safeNear), peak);
    pushSegment(positions, new THREE.Vector3(halfWidth, halfHeight, -safeNear), peak);

    const gizmo = linesGizmo(positions, color, opacity, componentId);
    gizmo.userData.componentGizmoShape = 'frustum';
    gizmo.userData.componentGizmoClamped = drawnFar < (Number(far) || 0);
    return gizmo;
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
        root.add(ownedArrow(
            normalizedDirection,
            new THREE.Vector3(),
            safeLength,
            color,
            opacity
        ));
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
