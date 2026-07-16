import * as THREE from 'three';

const MAX_DIMENSION = 10000;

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

/**
 * Build a conservative world-space AABB (or scaled sphere) from the object's
 * current visual root. Rotated boxes remain deterministic by enclosing the
 * rotated local box; no debug mesh is created, so picking is unaffected.
 */
export function computeObjectWalkCollider(object, component = {}) {
    const properties = localProperties(component);
    let matrix = fallbackObjectMatrix(object);
    if (object?.mesh?.matrixWorld?.isMatrix4) {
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

    const localHalfX = properties.sizeX / 2;
    const localHalfY = properties.sizeY / 2;
    const localHalfZ = properties.sizeZ / 2;
    return {
        ...base,
        halfSize: {
            x: Math.abs(elements[0]) * localHalfX
                + Math.abs(elements[4]) * localHalfY
                + Math.abs(elements[8]) * localHalfZ,
            y: Math.abs(elements[1]) * localHalfX
                + Math.abs(elements[5]) * localHalfY
                + Math.abs(elements[9]) * localHalfZ,
            z: Math.abs(elements[2]) * localHalfX
                + Math.abs(elements[6]) * localHalfY
                + Math.abs(elements[10]) * localHalfZ
        }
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
        const collider = computeObjectWalkCollider(this.object, this.context.getComponent());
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
    }
}

export function createColliderWalkableComponentDefinition() {
    return {
        type: 'collider-walkable',
        version: 1,
        displayName: 'Collider / Walkable Surface',
        description: 'Adds an invisible static boundary used by Walk Mode for walls and walkable tops.',
        category: 'Navigation',
        targets: ['object'],
        allowMultiple: true,
        defaultProperties: {
            shape: 'box',
            solid: true,
            walkable: true,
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
