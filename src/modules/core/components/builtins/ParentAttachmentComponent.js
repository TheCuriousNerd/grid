import * as THREE from 'three';

const MAX_OFFSET = 1000000;
const MAX_SCALE = 10000;

function finiteNumber(value, fallback, min = -Infinity, max = Infinity) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? THREE.MathUtils.clamp(numeric, min, max) : fallback;
}

export function getParentAttachmentComponent(object) {
    return (object?.data?.components || []).find((component) =>
        component?.type === 'parent-attachment'
        && (component.version === undefined || component.version === 1)
        && component.enabled !== false
        && component.properties
    ) || null;
}

function objectBaseMatrix(object) {
    const position = new THREE.Vector3(
        finiteNumber(object?.position?.x, 0),
        finiteNumber(object?.position?.y, 0),
        finiteNumber(object?.position?.z, 0)
    );
    const rotation = new THREE.Euler(
        finiteNumber(object?.rotation?.x, 0),
        finiteNumber(object?.rotation?.y, 0),
        finiteNumber(object?.rotation?.z, 0),
        object?.rotation?.order || 'XYZ'
    );
    const scale = new THREE.Vector3(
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

function attachmentLocalMatrix(properties = {}) {
    return new THREE.Matrix4().compose(
        new THREE.Vector3(
            finiteNumber(properties.localX, 0, -MAX_OFFSET, MAX_OFFSET),
            finiteNumber(properties.localY, 0, -MAX_OFFSET, MAX_OFFSET),
            finiteNumber(properties.localZ, 0, -MAX_OFFSET, MAX_OFFSET)
        ),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(
            THREE.MathUtils.degToRad(finiteNumber(properties.localRotationX, 0, -36000, 36000)),
            THREE.MathUtils.degToRad(finiteNumber(properties.localRotationY, 0, -36000, 36000)),
            THREE.MathUtils.degToRad(finiteNumber(properties.localRotationZ, 0, -36000, 36000))
        )),
        new THREE.Vector3(
            finiteNumber(properties.localScaleX, 1, 0.001, MAX_SCALE),
            finiteNumber(properties.localScaleY, 1, 0.001, MAX_SCALE),
            finiteNumber(properties.localScaleZ, 1, 0.001, MAX_SCALE)
        )
    );
}

/**
 * Resolve an attachment tree entirely from serializable entity transforms.
 * No entity transform is written, so removing a component restores the exact
 * authored world fallback that existed before attachment.
 */
export function resolveAttachmentWorldMatrix(object, entitiesApi, options = {}, visited = new Set()) {
    if (!object?.id) return { matrix: objectBaseMatrix(object), error: 'Attachment host is missing' };
    if (visited.has(object.id)) {
        return { matrix: objectBaseMatrix(object), error: `Attachment cycle includes '${object.id}'` };
    }
    const nextVisited = new Set(visited);
    nextVisited.add(object.id);
    const override = options.worldMatrixOverrides instanceof Map
        ? options.worldMatrixOverrides.get(String(object.id))
        : null;
    if (override?.isMatrix4) return { matrix: override.clone(), error: null };
    if (object._suspendParentAttachment === true) {
        return { matrix: objectBaseMatrix(object), error: null };
    }

    const component = getParentAttachmentComponent(object);
    if (!component) return { matrix: objectBaseMatrix(object), error: null };

    const parentId = String(component.properties?.parentObjectId || '').trim();
    if (!parentId) {
        return { matrix: objectBaseMatrix(object), error: 'Choose a parent object ID' };
    }
    if (options.activeIds instanceof Set && !options.activeIds.has(parentId)) {
        return { matrix: objectBaseMatrix(object), error: `Parent '${parentId}' is not in the active layer` };
    }
    const parent = entitiesApi?.get?.(parentId);
    if (!parent) {
        return { matrix: objectBaseMatrix(object), error: `Parent '${parentId}' is unavailable` };
    }
    const parentResult = resolveAttachmentWorldMatrix(parent, entitiesApi, options, nextVisited);
    if (parentResult.error) {
        return { matrix: objectBaseMatrix(object), error: parentResult.error };
    }
    return {
        matrix: parentResult.matrix.clone().multiply(attachmentLocalMatrix(component.properties)),
        error: null
    };
}

/**
 * Convert a desired world transform into the serializable local TRS used by
 * an active Parent / Attachment component. `worldMatrixOverrides` lets a
 * multi-object edit resolve a parent (or ancestor) at its new pose before any
 * of the component records have been committed.
 */
export function attachmentPropertiesForWorldMatrix(
    object,
    worldMatrix,
    entitiesApi,
    options = {}
) {
    const component = getParentAttachmentComponent(object);
    if (!component) return { properties: null, error: 'Parent Attachment is not active' };
    if (!worldMatrix?.isMatrix4) return { properties: null, error: 'World transform is unavailable' };

    const parentId = String(component.properties?.parentObjectId || '').trim();
    if (!parentId) return { properties: null, error: 'Choose a parent object ID' };
    if (options.activeIds instanceof Set && !options.activeIds.has(parentId)) {
        return { properties: null, error: `Parent '${parentId}' is not in the active layer` };
    }
    const parent = entitiesApi?.get?.(parentId);
    if (!parent) return { properties: null, error: `Parent '${parentId}' is unavailable` };

    const parentResult = resolveAttachmentWorldMatrix(parent, entitiesApi, options);
    if (parentResult.error) return { properties: null, error: parentResult.error };

    const local = parentResult.matrix.clone().invert().multiply(worldMatrix);
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    local.decompose(position, quaternion, scale);
    if (![position.x, position.y, position.z, scale.x, scale.y, scale.z]
        .every(Number.isFinite)
        || Math.abs(position.x) > MAX_OFFSET
        || Math.abs(position.y) > MAX_OFFSET
        || Math.abs(position.z) > MAX_OFFSET
        || scale.x < 0.001 || scale.y < 0.001 || scale.z < 0.001
        || scale.x > MAX_SCALE || scale.y > MAX_SCALE || scale.z > MAX_SCALE) {
        return { properties: null, error: 'Attachment transform cannot use mirrored or zero scale' };
    }
    const recomposed = new THREE.Matrix4().compose(position, quaternion, scale);
    const hasUnrepresentableShear = local.elements.some((value, index) =>
        Math.abs(value - recomposed.elements[index]) > 1e-5);
    if (hasUnrepresentableShear) {
        return {
            properties: null,
            error: 'Attachment transform cannot preserve this pose under a rotated non-uniform scale'
        };
    }
    const rotation = new THREE.Euler().setFromQuaternion(quaternion, 'XYZ');
    return {
        properties: {
            ...(component.properties || {}),
            parentObjectId: parentId,
            localX: position.x,
            localY: position.y,
            localZ: position.z,
            localRotationX: THREE.MathUtils.radToDeg(rotation.x),
            localRotationY: THREE.MathUtils.radToDeg(rotation.y),
            localRotationZ: THREE.MathUtils.radToDeg(rotation.z),
            localScaleX: scale.x,
            localScaleY: scale.y,
            localScaleZ: scale.z
        },
        error: null
    };
}

function applyWorldMatrixToMesh(mesh, worldMatrix) {
    let localMatrix = worldMatrix;
    if (mesh?.parent?.matrixWorld?.isMatrix4) {
        mesh.parent.updateMatrixWorld?.(true);
        localMatrix = mesh.parent.matrixWorld.clone().invert().multiply(worldMatrix);
    }
    localMatrix.decompose(mesh.position, mesh.quaternion, mesh.scale);
    mesh.updateMatrix?.();
    mesh.updateMatrixWorld?.(true);
}

function restoreObjectMeshTransform(object) {
    if (!object?.mesh) return;
    object.mesh.position?.copy?.(object.position);
    if (object.mesh.rotation?.copy && object.rotation) object.mesh.rotation.copy(object.rotation);
    object.mesh.scale?.copy?.(object.scale);
    object.mesh.updateMatrix?.();
    object.mesh.updateMatrixWorld?.(true);
}

export class ParentAttachmentComponentRuntime {
    constructor(context) {
        this.context = context;
        this.object = context.object;
        this.updatePriority = 50;
        this.needsUpdate = true;
        this.destroyed = false;
    }

    start() {
        if (!this.object?.mesh) throw new Error('Parent Attachment requires an object visual root');
        this.updateFrame();
    }

    update() {
        this.updateFrame();
    }

    updateFrame() {
        if (this.destroyed || !this.object?.mesh) return;
        // WorldInteractions materializes an attached object's visible world
        // pose into its entity transform while a user gesture is active. The
        // normal Entity update then provides the preview; do not overwrite it
        // with the last committed local transform before the gesture ends.
        if (this.object._suspendParentAttachment === true) return;
        const entitiesApi = this.context.grid.modules.get('core.entities')?.api;
        const activeIds = this.context.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
        const result = resolveAttachmentWorldMatrix(this.object, entitiesApi, { activeIds });
        if (result.error) {
            restoreObjectMeshTransform(this.object);
            this.context.setStatus('error', result.error);
            return;
        }
        applyWorldMatrixToMesh(this.object.mesh, result.matrix);
        this.object.nameTag?.update?.(this.object);
        this.context.setStatus('ready', '');
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        restoreObjectMeshTransform(this.object);
    }
}

export function createParentAttachmentComponentDefinition() {
    return {
        type: 'parent-attachment',
        version: 1,
        displayName: 'Parent / Attachment',
        description: 'Visually follows another object using a serializable local transform.',
        category: 'Structure',
        targets: ['object'],
        allowMultiple: false,
        defaultProperties: {
            parentObjectId: '',
            localX: 0,
            localY: 0,
            localZ: 0,
            localRotationX: 0,
            localRotationY: 0,
            localRotationZ: 0,
            localScaleX: 1,
            localScaleY: 1,
            localScaleZ: 1
        },
        propertySchema: {
            parentObjectId: {
                type: 'string',
                label: 'Parent object ID',
                placeholder: 'Object UUID',
                description: 'The parent must exist in the same active layer.'
            },
            localX: { type: 'number', label: 'Local position X', min: -MAX_OFFSET, max: MAX_OFFSET, step: 0.1 },
            localY: { type: 'number', label: 'Local position Y', min: -MAX_OFFSET, max: MAX_OFFSET, step: 0.1 },
            localZ: { type: 'number', label: 'Local position Z', min: -MAX_OFFSET, max: MAX_OFFSET, step: 0.1 },
            localRotationX: { type: 'number', label: 'Local rotation X degrees', min: -36000, max: 36000, step: 1 },
            localRotationY: { type: 'number', label: 'Local rotation Y degrees', min: -36000, max: 36000, step: 1 },
            localRotationZ: { type: 'number', label: 'Local rotation Z degrees', min: -36000, max: 36000, step: 1 },
            localScaleX: { type: 'number', label: 'Local scale X', min: 0.001, max: MAX_SCALE, step: 0.1 },
            localScaleY: { type: 'number', label: 'Local scale Y', min: 0.001, max: MAX_SCALE, step: 0.1 },
            localScaleZ: { type: 'number', label: 'Local scale Z', min: 0.001, max: MAX_SCALE, step: 0.1 }
        },
        createRuntime: (context) => new ParentAttachmentComponentRuntime(context)
    };
}
