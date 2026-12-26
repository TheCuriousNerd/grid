// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import {
    createWireBoxGizmo,
    createWireSphereGizmo,
    disposeComponentGizmo,
    syncComponentGizmoWorldTransform,
    tagComponentGizmo
} from '../ComponentGizmos.js';

const MAX_DIMENSION = 10000;
const SOLID_GIZMO_COLOR = 0xfb7185;
const WALKABLE_GIZMO_COLOR = 0x4ade80;
const INACTIVE_GIZMO_COLOR = 0x94a3b8;

function finiteNumber(value, fallback, min = -Infinity, max = Infinity) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? THREE.MathUtils.clamp(numeric, min, max) : fallback;
}

function localProperties(component = {}) {
    const properties = component?.properties || {};
    return {
        shape: properties.shape === 'sphere' ? 'sphere' : 'box',
        solid: properties.solid !== false,
        walkable: properties.walkable !== false,
        offsetX: finiteNumber(properties.offsetX, 0, -MAX_DIMENSION, MAX_DIMENSION),
        offsetY: finiteNumber(properties.offsetY, 0, -MAX_DIMENSION, MAX_DIMENSION),
        offsetZ: finiteNumber(properties.offsetZ, 0, -MAX_DIMENSION, MAX_DIMENSION),
        sizeX: finiteNumber(properties.sizeX, 1, 0.01, MAX_DIMENSION),
        sizeY: finiteNumber(properties.sizeY, 1, 0.01, MAX_DIMENSION),
        sizeZ: finiteNumber(properties.sizeZ, 1, 0.01, MAX_DIMENSION),
        radius: finiteNumber(properties.radius, 0.5, 0.01, MAX_DIMENSION)
    };
}

function fallbackObjectMatrix(object) {
    const position = object?.position?.isVector3
        ? object.position
        : new THREE.Vector3(
            finiteNumber(object?.position?.x, 0),
            finiteNumber(object?.position?.y, 0),
            finiteNumber(object?.position?.z, 0)
        );
    const rotation = object?.rotation?.isEuler
        ? object.rotation
        : new THREE.Euler(
            finiteNumber(object?.rotation?.x, 0),
            finiteNumber(object?.rotation?.y, 0),
            finiteNumber(object?.rotation?.z, 0)
        );
    const scale = object?.scale?.isVector3
        ? object.scale
        : new THREE.Vector3(
            finiteNumber(object?.scale?.x, 1),
            finiteNumber(object?.scale?.y, 1),
            finiteNumber(object?.scale?.z, 1)
        );
    return new THREE.Matrix4().compose(
        position,
        new THREE.Quaternion().setFromEuler(rotation),
        scale
    );
}

function helperMaterial(color, opacity = 0.84) {
    return new THREE.LineBasicMaterial({
        color,
        transparent: opacity < 1,
        opacity,
        depthTest: false,
        depthWrite: false,
        toneMapped: false
    });
}

function boxWalkableFaces(collider) {
    const rotation = new THREE.Quaternion().copy(collider.rotation || new THREE.Quaternion());
    return [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)]
        .flatMap((axis, index) => {
            const worldY = axis.applyQuaternion(rotation).y;
            return Math.abs(worldY) > 1e-5 ? [{ axis: index, sign: Math.sign(worldY) }] : [];
        });
}

function createBoxWalkableSurfaceGizmo(collider, componentId) {
    const half = [collider.halfSize.x, collider.halfSize.y, collider.halfSize.z];
    const positions = [];
    // Mark the upward-facing hull, including the sloped faces of a rotated box.
    for (const { axis, sign } of boxWalkableFaces(collider)) {
        const u = (axis + 1) % 3;
        const v = (axis + 2) % 3;
        const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => {
            const point = [0, 0, 0];
            point[axis] = half[axis] * sign;
            point[u] = half[u] * a;
            point[v] = half[v] * b;
            return point;
        });
        for (const [a, b] of [[0, 1], [1, 2], [2, 3], [3, 0], [0, 2], [1, 3]]) {
            positions.push(...corners[a], ...corners[b]);
        }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    const surface = new THREE.LineSegments(geometry, helperMaterial(WALKABLE_GIZMO_COLOR, 0.92));
    surface.userData.walkColliderGizmoRole = 'walkable-surface';
    return tagComponentGizmo(surface, componentId);
}

function createSphereWalkableSurfaceGizmo(collider, componentId) {
    // Walk mode resolves a sphere against its curved upper hemisphere, so show
    // that surface rather than an inaccurate flat cap.
    const source = new THREE.SphereGeometry(
        Math.max(0.001, collider.radius),
        24,
        8,
        0,
        Math.PI * 2,
        0,
        Math.PI / 2
    );
    const geometry = new THREE.WireframeGeometry(source);
    source.dispose();
    const surface = new THREE.LineSegments(
        geometry,
        helperMaterial(WALKABLE_GIZMO_COLOR, 0.92)
    );
    surface.userData.walkColliderGizmoRole = 'walkable-surface';
    return tagComponentGizmo(surface, componentId);
}

export function createWalkColliderGizmo(collider, componentId = null) {
    const root = new THREE.Group();
    root.name = `grid-walk-collider-gizmo:${componentId || 'unknown'}`;

    if (collider.solid || !collider.walkable) {
        const bounds = collider.shape === 'sphere'
            ? createWireSphereGizmo({
                radius: collider.radius,
                color: collider.solid ? SOLID_GIZMO_COLOR : INACTIVE_GIZMO_COLOR,
                opacity: collider.solid ? 0.82 : 0.5,
                componentId
            })
            : createWireBoxGizmo({
                width: collider.halfSize.x * 2,
                height: collider.halfSize.y * 2,
                depth: collider.halfSize.z * 2,
                color: collider.solid ? SOLID_GIZMO_COLOR : INACTIVE_GIZMO_COLOR,
                opacity: collider.solid ? 0.82 : 0.5,
                componentId
            });
        bounds.userData.walkColliderGizmoRole = collider.solid ? 'solid-bounds' : 'inactive-bounds';
        root.add(bounds);
    }

    if (collider.walkable) {
        root.add(collider.shape === 'sphere'
            ? createSphereWalkableSurfaceGizmo(collider, componentId)
            : createBoxWalkableSurfaceGizmo(collider, componentId));
    }

    root.userData.walkColliderGizmo = true;
    root.userData.walkColliderShape = collider.shape;
    return tagComponentGizmo(root, componentId);
}

/**
 * Build a world-space oriented box (or scaled sphere) from the object's
 * current visual root. Dimensions stay in the box's rotated frame. Optional
 * editor visualization is built separately and remains non-pickable.
 */
export function computeObjectWalkCollider(object, component = {}) {
    const properties = localProperties(component);
    let matrix = fallbackObjectMatrix(object);
    if (object?.mesh?.matrixWorld?.isMatrix4) {
        object.mesh.updateWorldMatrix?.(true, false);
        object.mesh.updateMatrixWorld?.(true);
        matrix = object.mesh.matrixWorld;
    }

    const center = new THREE.Vector3(
        properties.offsetX,
        properties.offsetY,
        properties.offsetZ
    ).applyMatrix4(matrix);
    const elements = matrix.elements;
    const axisScaleX = Math.hypot(elements[0], elements[1], elements[2]);
    const axisScaleY = Math.hypot(elements[4], elements[5], elements[6]);
    const axisScaleZ = Math.hypot(elements[8], elements[9], elements[10]);
    const base = {
        shape: properties.shape,
        center: { x: center.x, y: center.y, z: center.z },
        solid: properties.solid,
        walkable: properties.walkable,
        objectId: object?.id || null
    };

    if (properties.shape === 'sphere') {
        return {
            ...base,
            radius: properties.radius * Math.max(axisScaleX, axisScaleY, axisScaleZ)
        };
    }

    const rotation = new THREE.Quaternion();
    matrix.decompose(new THREE.Vector3(), rotation, new THREE.Vector3());
    rotation.normalize();
    const axes = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)]
        .map((axis) => axis.applyQuaternion(rotation));
    const localHalf = [properties.sizeX / 2, properties.sizeY / 2, properties.sizeZ / 2];
    // Project the transformed edges into the rotated frame. Ordinary TRS keeps
    // exact dimensions; sheared parent transforms get a conservative enclosure.
    const half = axes.map((axis) => localHalf.reduce((sum, size, index) => {
        const offset = index * 4;
        return sum + size * Math.abs(axis.x * elements[offset]
            + axis.y * elements[offset + 1] + axis.z * elements[offset + 2]);
    }, 0));
    return {
        ...base,
        rotation: { x: rotation.x, y: rotation.y, z: rotation.z, w: rotation.w },
        halfSize: { x: half[0], y: half[1], z: half[2] }
    };
}

export class ColliderWalkableComponentRuntime {
    constructor(context) {
        this.context = context;
        this.object = context.object;
        this.updatePriority = 100;
        this.ownerToken = Symbol(`walk-collider:${context.component?.id || 'unknown'}`);
        this.needsUpdate = true;
        this.destroyed = false;
        this.lastSnapshot = null;
        this.registeredSceneApi = null;
        this.registeredSceneToken = null;
        this.colliderGizmo = null;
        this.lastGizmoSnapshot = null;
        this.gizmoPosition = new THREE.Vector3();
        this.gizmoRotation = new THREE.Quaternion();
    }

    start() {
        if (!this.object) throw new Error('Walkable Collider requires an object host');
        this._sync(true);
    }

    update() {
        this.lastSnapshot = null;
        this._sync(true);
    }

    updateFrame() {
        this._sync(false);
    }

    _sceneApi() {
        return this.context.grid.modules.get('core.scene')?.api || null;
    }

    _sync(force) {
        if (this.destroyed) return false;
        const component = this.context.getComponent();
        const collider = computeObjectWalkCollider(this.object, component);
        this._updateGizmo(collider, component);
        this._syncGizmoWorldTransform(collider);
        const snapshot = JSON.stringify(collider);
        const sceneApi = this._sceneApi();
        if (!sceneApi?.updateWalkCollider) {
            this.context.setStatus('loading', 'Waiting for the scene');
            return false;
        }

        // A scene hot reload replaces the API object and its registry. Register
        // even when the numeric bounds themselves have not changed.
        const sceneToken = sceneApi.getWalkColliderRegistryToken?.() || sceneApi;
        if (!force && snapshot === this.lastSnapshot
            && sceneApi === this.registeredSceneApi
            && sceneToken === this.registeredSceneToken) {
            return true;
        }
        const applied = sceneApi.updateWalkCollider(this.ownerToken, collider);
        if (!applied) {
            this.context.setStatus('loading', 'Waiting for the scene');
            return false;
        }
        this.lastSnapshot = snapshot;
        this.registeredSceneApi = sceneApi;
        this.registeredSceneToken = sceneToken;
        this.context.setStatus('ready', '');
        return true;
    }

    _updateGizmo(collider, component = this.context.getComponent()) {
        const showGizmo = component?.properties?.showGizmo === true
            || this.context.isEditorFocused?.() === true;
        const geometrySnapshot = JSON.stringify({
            showGizmo,
            shape: collider.shape,
            solid: collider.solid,
            walkable: collider.walkable,
            radius: collider.radius,
            halfSize: collider.halfSize,
            walkableFaces: collider.shape === 'box' && collider.walkable ? boxWalkableFaces(collider) : null
        });
        if (geometrySnapshot === this.lastGizmoSnapshot) return;
        this.lastGizmoSnapshot = geometrySnapshot;
        disposeComponentGizmo(this.colliderGizmo);
        this.colliderGizmo = null;
        if (!showGizmo || this.destroyed || !this.object?.mesh?.add) return;
        this.colliderGizmo = createWalkColliderGizmo(collider, component?.id);
        this.object.mesh.add(this.colliderGizmo);
    }

    _syncGizmoWorldTransform(collider) {
        if (!this.colliderGizmo || !this.object?.mesh) return;
        this.gizmoPosition.set(collider.center.x, collider.center.y, collider.center.z);
        this.gizmoRotation.copy(collider.rotation || new THREE.Quaternion());
        syncComponentGizmoWorldTransform(this.colliderGizmo, this.object.mesh, {
            position: this.gizmoPosition,
            quaternion: this.gizmoRotation
        });
    }

    setEditorFocused() {
        this.lastGizmoSnapshot = null;
        this._sync(true);
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        // Unregister from both the API that accepted the token and the live API
        // if they differ. Token identity keeps either call harmlessly scoped.
        this.registeredSceneApi?.unregisterWalkCollider?.(this.ownerToken);
        const live = this._sceneApi();
        if (live !== this.registeredSceneApi) live?.unregisterWalkCollider?.(this.ownerToken);
        this.registeredSceneApi = null;
        this.registeredSceneToken = null;
        this.lastSnapshot = null;
        disposeComponentGizmo(this.colliderGizmo);
        this.colliderGizmo = null;
        this.lastGizmoSnapshot = null;
    }
}

export function createColliderWalkableComponentDefinition() {
    return {
        type: 'collider-walkable',
        version: 1,
        displayName: 'Collider / Walkable Surface',
        description: 'Adds an invisible wall or floor for Walk Mode. For physics, use Physics Collider.',
        keywords: ['wall', 'solid', 'floor', 'block', 'stand', 'platform'],
        essentials: ['shape', 'solid', 'walkable', 'sizeX', 'sizeY', 'sizeZ', 'radius'],
        category: 'Navigation',
        targets: ['object'],
        allowMultiple: true,
        defaultProperties: {
            shape: 'box',
            solid: true,
            walkable: true,
            showGizmo: false,
            sizeX: 1,
            sizeY: 1,
            sizeZ: 1,
            radius: 0.5,
            offsetX: 0,
            offsetY: 0,
            offsetZ: 0
        },
        propertySchema: {
            shape: {
                type: 'enum',
                label: 'Shape',
                options: [
                    { value: 'box', label: 'Box' },
                    { value: 'sphere', label: 'Sphere' }
                ]
            },
            solid: {
                type: 'boolean', label: 'Block movement',
                description: 'Blocks horizontal movement and upward passage through the underside.'
            },
            walkable: {
                type: 'boolean', label: 'Walkable top',
                description: 'Allows Walk Mode to land on and stand on the upper surface.'
            },
            showGizmo: {
                type: 'boolean', label: 'Show collision visualization',
                description: 'Shows solid bounds in pink and walkable surfaces in green. The helper is visual only and cannot be selected.'
            },
            sizeX: {
                type: 'number', label: 'Width', min: 0.01, max: MAX_DIMENSION, step: 0.1,
                visibleWhen: { property: 'shape', equals: 'box' }
            },
            sizeY: {
                type: 'number', label: 'Height', min: 0.01, max: MAX_DIMENSION, step: 0.1,
                visibleWhen: { property: 'shape', equals: 'box' }
            },
            sizeZ: {
                type: 'number', label: 'Depth', min: 0.01, max: MAX_DIMENSION, step: 0.1,
                visibleWhen: { property: 'shape', equals: 'box' }
            },
            radius: {
                type: 'number', label: 'Radius', min: 0.01, max: MAX_DIMENSION, step: 0.1,
                visibleWhen: { property: 'shape', equals: 'sphere' }
            },
            offsetX: { type: 'number', label: 'Local offset X', min: -MAX_DIMENSION, max: MAX_DIMENSION, step: 0.1 },
            offsetY: { type: 'number', label: 'Local offset Y', min: -MAX_DIMENSION, max: MAX_DIMENSION, step: 0.1 },
            offsetZ: { type: 'number', label: 'Local offset Z', min: -MAX_DIMENSION, max: MAX_DIMENSION, step: 0.1 }
        },
        createRuntime: (context) => new ColliderWalkableComponentRuntime(context)
    };
}
