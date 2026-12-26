// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { allowSpaceTeleport } from '../../spaces/SpaceTeleportPolicy.js';
import {
    createComponentGizmoController,
    createPoseMarkerGizmo,
    forwardFromYawDegrees
} from '../ComponentGizmos.js';

const SPAWN_SETTING_KEY = 'portalSpawnPoint';
const PORTAL_GIZMO_COLOR = 0x38bdf8;
const MAX_COORDINATE = 1000000;
const MAX_PUBLIC_KEY_LENGTH = 4096;

function finiteNumber(value, fallback = 0, min = -MAX_COORDINATE, max = MAX_COORDINATE) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? THREE.MathUtils.clamp(numeric, min, max) : fallback;
}

function pointFromProperties(properties = {}) {
    return {
        x: finiteNumber(properties.x),
        y: finiteNumber(properties.y),
        z: finiteNumber(properties.z)
    };
}

function offsetPoint(point, properties = {}) {
    return {
        x: point.x + finiteNumber(properties.offsetX),
        y: point.y + finiteNumber(properties.offsetY),
        z: point.z + finiteNumber(properties.offsetZ)
    };
}

function getObjectWorldPosition(object) {
    if (object?.mesh?.getWorldPosition) {
        object.mesh.updateMatrixWorld?.(true);
        const point = object.mesh.getWorldPosition(new THREE.Vector3());
        return { x: point.x, y: point.y, z: point.z };
    }
    if (!object?.position) return null;
    const point = {
        x: Number(object.position.x),
        y: Number(object.position.y),
        z: Number(object.position.z)
    };
    return Object.values(point).every(Number.isFinite) ? point : null;
}

function currentUserKey(grid) {
    return grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || null;
}

function normalizePublicKey(value) {
    if (typeof value !== 'string') return null;
    const key = value.trim();
    return key && key.length <= MAX_PUBLIC_KEY_LENGTH && !/\s/.test(key) ? key : null;
}

export function isOwnedPortalLayer(grid, layerId) {
    const id = Number(layerId);
    if (!Number.isSafeInteger(id) || id < 0) return false;
    const userKey = currentUserKey(grid);
    const info = grid.modules.get('core.spaces')?.api?.getLayerInfo?.(id);
    return !!userKey && info?.owner === userKey;
}

/** Move only the local camera. Portal activation never mutates world entities. */
export function teleportSceneCamera(scene, destination) {
    const camera = scene?.camera;
    const position = destination?.position;
    if (!camera?.position || ![position?.x, position?.y, position?.z].every(Number.isFinite)) {
        return false;
    }
    camera.position.set(position.x, position.y, position.z);

    const yaw = Number(destination?.yaw);
    if (Number.isFinite(yaw) && camera.quaternion) {
        const orientation = new THREE.Euler().setFromQuaternion(camera.quaternion, 'YXZ');
        orientation.y = THREE.MathUtils.degToRad(yaw);
        camera.quaternion.setFromEuler(orientation);
    }
    camera.updateMatrixWorld?.(true);
    scene.api?.resetMovement?.();
    if (scene.freeLookDelta) {
        scene.freeLookDelta.x = 0;
        scene.freeLookDelta.y = 0;
    }
    return true;
}

export class PortalSpawnComponentRuntime {
    constructor(context) {
        this.context = context;
        this.destroyed = false;
        this.needsUpdate = true;
        this.updatePriority = 110;
        this.gizmos = createComponentGizmoController(context, {
            // The arrival point is authored in world coordinates, so the helper
            // hangs off the scene rather than inheriting the portal's transform.
            host: () => context.grid.modules.get('core.scene')?.scene || null,
            build: ({ properties, componentId }) => this._buildGizmo(properties, componentId)
        });
    }

    start() {
        if (!this.context.object) throw new Error('Portal / Spawn Point requires an object host');
        this.gizmos.refresh();
    }

    _buildGizmo(properties, componentId) {
        // A layer destination lives in a different layer than the one being
        // edited. Drawing it here would point at a place that is not there.
        const mode = ['object', 'layer'].includes(properties.targetMode)
            ? properties.targetMode
            : 'coordinates';
        if (mode === 'layer') return null;
        const position = mode === 'object'
            ? this._resolveObjectDestination(properties)
            : offsetPoint(pointFromProperties(properties), properties);
        if (!position || !Object.values(position).every(Number.isFinite)) return null;
        const marker = createPoseMarkerGizmo({
            radius: 0.6,
            forward: forwardFromYawDegrees(finiteNumber(properties.yaw, 0, -36000, 36000)),
            color: PORTAL_GIZMO_COLOR,
            componentId
        });
        marker.position.set(position.x, position.y, position.z);
        return marker;
    }

    update() {
        this.gizmos.refresh();
    }

    updateFrame() {
        // An object destination moves with the object it tracks.
        if (!this.gizmos.current) return;
        if (this._properties().targetMode !== 'object') return;
        this.gizmos.refresh();
    }

    setEditorFocused() {
        this.gizmos.refresh();
    }

    async handleEvent(eventName) {
        const component = this.context.getComponent();
        if (eventName !== 'interact' || component?.properties?.activateOnInteract === false) {
            return false;
        }
        return await this.activate();
    }

    _properties() {
        return this.context.getComponent()?.properties || {};
    }

    _resolvePortalOwner(properties) {
        const configuredOwner = normalizePublicKey(properties.targetOwner);
        if (configuredOwner) return configuredOwner;

        const objectOwner = normalizePublicKey(this.context.object?.data?.owner);
        if (objectOwner) return objectOwner;

        const spaces = this.context.grid.modules.get('core.spaces')?.api;
        const hostLayer = Number(this.context.host?.layerId);
        const worldContext = spaces?.getContext?.() || {};
        if (worldContext.type === 'visiting' && hostLayer < 0) {
            return normalizePublicKey(worldContext.owner);
        }
        return normalizePublicKey(spaces?.getLayerInfo?.(hostLayer)?.owner)
            || normalizePublicKey(worldContext.owner);
    }

    _resolveObjectDestination(properties) {
        const requestedId = String(properties.targetObjectId || '').trim();
        const objectId = requestedId === 'self' ? this.context.object?.id : requestedId;
        if (!objectId) return null;
        const spaces = this.context.grid.modules.get('core.spaces');
        const activeIds = spaces?.api?.getActiveEntityIds?.();
        if (activeIds instanceof Set && !activeIds.has(objectId)) return null;
        const object = this.context.grid.modules.get('core.entities')?.api?.get?.(objectId);
        const point = getObjectWorldPosition(object);
        return point ? offsetPoint(point, properties) : null;
    }

    _resolveConfiguredDestination({ requireOwnedLayer = false } = {}) {
        const properties = this._properties();
        const spaces = this.context.grid.modules.get('core.spaces');
        const mode = ['object', 'layer'].includes(properties.targetMode)
            ? properties.targetMode
            : 'coordinates';
        let layerId = Number(spaces?.api?.getActiveLayer?.());
        let ownerPublicKey = null;
        let position;

        if (mode === 'object') {
            position = this._resolveObjectDestination(properties);
        } else {
            position = offsetPoint(pointFromProperties(properties), properties);
            if (mode === 'layer') {
                layerId = Number(properties.targetLayer);
                ownerPublicKey = this._resolvePortalOwner(properties);
            }
        }
        if (!position || !Object.values(position).every(Number.isFinite)) return null;
        if (!Number.isSafeInteger(layerId) || (mode === 'layer' && layerId < 0)) return null;
        if (mode === 'layer' && !ownerPublicKey) return null;
        if (requireOwnedLayer) {
            const userKey = currentUserKey(this.context.grid);
            if ((ownerPublicKey && ownerPublicKey !== userKey)
                || !isOwnedPortalLayer(this.context.grid, layerId)) return null;
        }
        return {
            layerId,
            ...(ownerPublicKey ? { ownerPublicKey } : {}),
            position,
            yaw: finiteNumber(properties.yaw, 0, -36000, 36000)
        };
    }

    _isCurrentLayerDestination(spaces, ownerPublicKey, layerId) {
        const context = spaces?.api?.getContext?.() || {};
        const userKey = currentUserKey(this.context.grid);
        if (ownerPublicKey === userKey) {
            return context.type === 'personal'
                && Number(spaces?.api?.getActiveLayer?.()) === layerId;
        }
        return context.type === 'visiting'
            && context.owner === ownerPublicKey
            && Number(context.targetLayer) === layerId;
    }

    async _enterLayerDestination(spaces, ownerPublicKey, layerId) {
        if (this._isCurrentLayerDestination(spaces, ownerPublicKey, layerId)) return true;

        const userKey = currentUserKey(this.context.grid);
        if (ownerPublicKey === userKey) {
            if (!isOwnedPortalLayer(this.context.grid, layerId)) return false;
            const context = spaces?.api?.getContext?.() || {};
            return context.type === 'personal'
                ? await spaces?.api?.switchLayer?.(layerId) === true
                : await spaces?.api?.returnHome?.(layerId) === true;
        }

        // enterUserLayer performs the normal signed, owner-authoritative
        // permission request. A portal is only a destination and never grants
        // or raises access to the target layer.
        return await spaces?.api?.enterUserLayer?.(ownerPublicKey, layerId) === true;
    }

    async _activateDestination(destination, kind = 'general') {
        if (!destination || this.destroyed) return false;
        if (!allowSpaceTeleport(this.context.grid, kind)) return false;
        const spaces = this.context.grid.modules.get('core.spaces');
        if (destination.ownerPublicKey) {
            const entered = await this._enterLayerDestination(
                spaces,
                destination.ownerPublicKey,
                destination.layerId
            );
            if (!entered) return false;
        } else {
            const activeLayer = Number(spaces?.api?.getActiveLayer?.());
            if (destination.layerId !== activeLayer) {
                if (!isOwnedPortalLayer(this.context.grid, destination.layerId)) return false;
                const switched = await spaces?.api?.switchLayer?.(destination.layerId);
                if (!switched) return false;
                // The successful switch intentionally destroys runtimes from
                // the previous layer, including this portal. Finish the
                // user-started navigation against the live scene rather than
                // treating that expected teardown as cancellation.
            }
        }
        const scene = this.context.grid.modules.get('core.scene');
        return teleportSceneCamera(scene, destination);
    }

    async activate() {
        const destination = this._resolveConfiguredDestination();
        if (!destination) return false;
        return await this._activateDestination(destination);
    }

    async setSpawn() {
        // A spawn is a durable local preference. Only a layer owned by the
        // current user may be persisted, even if a visitor can activate a
        // coordinate-only portal in the space they are viewing.
        const destination = this._resolveConfiguredDestination({ requireOwnedLayer: true });
        if (!destination || this.destroyed) return false;
        const storage = this.context.grid.modules.get('core.storage')?.api;
        if (!storage?.setUserSetting) return false;
        return await storage.setUserSetting(SPAWN_SETTING_KEY, {
            layerId: destination.layerId,
            position: destination.position,
            yaw: destination.yaw
        }) === true;
    }

    async returnToSpawn() {
        if (!allowSpaceTeleport(this.context.grid, 'spawn')) return false;
        const storage = this.context.grid.modules.get('core.storage')?.api;
        if (!storage?.getUserSettings || this.destroyed) return false;
        const settings = await storage.getUserSettings();
        const raw = settings?.[SPAWN_SETTING_KEY];
        const destination = {
            layerId: Number(raw?.layerId),
            position: {
                x: Number(raw?.position?.x),
                y: Number(raw?.position?.y),
                z: Number(raw?.position?.z)
            },
            yaw: Number(raw?.yaw)
        };
        if (!Number.isSafeInteger(destination.layerId)
            || !Object.values(destination.position).every(Number.isFinite)
            || !Number.isFinite(destination.yaw)
            || !isOwnedPortalLayer(this.context.grid, destination.layerId)) return false;
        return await this._activateDestination(destination, 'spawn');
    }

    destroy() {
        this.destroyed = true;
        this.gizmos.destroy();
    }
}

export function createPortalSpawnComponentDefinition() {
    return {
        type: 'portal-spawn',
        version: 1,
        displayName: 'Portal / Spawn Point',
        description: 'Takes people somewhere else.',
        keywords: ['teleport', 'travel', 'warp', 'door'],
        essentials: ['targetMode', 'targetObjectId', 'targetOwner', 'targetLayer', 'x', 'y', 'z',
            'activateOnInteract', 'prompt'],
        category: 'Navigation',
        targets: ['object'],
        allowMultiple: true,
        defaultProperties: {
            targetMode: 'coordinates',
            targetObjectId: '',
            targetOwner: '',
            targetLayer: 0,
            x: 0,
            y: 0,
            z: 0,
            offsetX: 0,
            offsetY: 0,
            offsetZ: 0,
            yaw: 0,
            activateOnInteract: true,
            prompt: 'Enter portal',
            showGizmo: false
        },
        propertySchema: {
            targetMode: {
                type: 'enum', label: 'Destination',
                options: [
                    { value: 'coordinates', label: 'Local coordinates' },
                    { value: 'object', label: 'Object' },
                    { value: 'layer', label: 'User layer' }
                ]
            },
            targetObjectId: {
                // Stays a string so the serialized shape and component version
                // are unchanged; the hint only swaps the control for a picker.
                type: 'string', editor: 'objectRef', label: 'Target object',
                // 'self' predates the picker and still means the portal's own
                // object, so it stays a named choice rather than a typed id.
                selfValue: 'self', selfLabel: 'This object',
                description: 'Arrive at this object plus the offset below.',
                visibleWhen: { property: 'targetMode', equals: 'object' }
            },
            targetOwner: {
                type: 'string',
                label: 'Layer owner public key',
                description: "Leave blank to use the portal object's owner.",
                placeholder: "Blank uses this portal's owner",
                maxLength: MAX_PUBLIC_KEY_LENGTH,
                pattern: '^\\S*$',
                visibleWhen: { property: 'targetMode', equals: 'layer' }
            },
            targetLayer: {
                type: 'integer', label: 'Layer ID', min: 0, max: 1000000, step: 1,
                visibleWhen: { property: 'targetMode', equals: 'layer' }
            },
            x: {
                type: 'number', label: 'Arrival X', min: -MAX_COORDINATE, max: MAX_COORDINATE, step: 0.1,
                visibleWhen: { property: 'targetMode', oneOf: ['coordinates', 'layer'] }
            },
            y: {
                type: 'number', label: 'Arrival Y', min: -MAX_COORDINATE, max: MAX_COORDINATE, step: 0.1,
                visibleWhen: { property: 'targetMode', oneOf: ['coordinates', 'layer'] }
            },
            z: {
                type: 'number', label: 'Arrival Z', min: -MAX_COORDINATE, max: MAX_COORDINATE, step: 0.1,
                visibleWhen: { property: 'targetMode', oneOf: ['coordinates', 'layer'] }
            },
            offsetX: { type: 'number', label: 'Arrival offset X', min: -MAX_COORDINATE, max: MAX_COORDINATE, step: 0.1 },
            offsetY: { type: 'number', label: 'Arrival offset Y', min: -MAX_COORDINATE, max: MAX_COORDINATE, step: 0.1 },
            offsetZ: { type: 'number', label: 'Arrival offset Z', min: -MAX_COORDINATE, max: MAX_COORDINATE, step: 0.1 },
            yaw: { type: 'number', label: 'Arrival yaw degrees', min: -36000, max: 36000, step: 1 },
            activateOnInteract: {
                type: 'boolean', label: 'Activate on interaction',
                description: 'Makes this component itself provide the object interaction.'
            },
            prompt: {
                type: 'string', label: 'Interaction label', placeholder: 'Enter portal',
                visibleWhen: { property: 'activateOnInteract', equals: true }
            },
            showGizmo: {
                type: 'boolean', label: 'Show arrival marker',
                description: 'Draws where this portal drops you and which way you face. A user-layer destination is in another layer and cannot be previewed here.',
                visibleWhen: { property: 'targetMode', oneOf: ['coordinates', 'object'] }
            }
        },
        actions: {
            activate: {
                displayName: 'Activate portal',
                execute: (runtime) => runtime.activate()
            },
            'set-spawn': {
                displayName: 'Set as spawn point',
                execute: (runtime) => runtime.setSpawn()
            },
            'return-to-spawn': {
                displayName: 'Return to saved spawn',
                execute: (runtime) => runtime.returnToSpawn()
            }
        },
        createRuntime: (context) => new PortalSpawnComponentRuntime(context)
    };
}
