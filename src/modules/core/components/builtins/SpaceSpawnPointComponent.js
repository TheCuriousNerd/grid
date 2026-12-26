// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { allowSpaceTeleport } from '../../spaces/SpaceTeleportPolicy.js';
import { teleportSceneCamera } from './PortalSpawnComponent.js';
import {
    createComponentGizmoController,
    createPoseMarkerGizmo,
    forwardFromYawDegrees
} from '../ComponentGizmos.js';

const MAX_COORDINATE = 1000000;
const SPAWN_GIZMO_COLOR = 0x4ade80;

function finiteNumber(value, fallback = 0, min = -MAX_COORDINATE, max = MAX_COORDINATE) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? THREE.MathUtils.clamp(numeric, min, max) : fallback;
}

export function spawnPointDestination(properties = {}) {
    return {
        position: {
            x: finiteNumber(properties.x),
            y: finiteNumber(properties.y, 5),
            z: finiteNumber(properties.z, 10)
        },
        yaw: finiteNumber(properties.yaw, 0, -36000, 36000)
    };
}

export function captureSceneCameraSpawnPoint(scene) {
    const camera = scene?.camera;
    if (!camera?.position || !camera?.quaternion) return null;
    // Spawn points are restored by writing directly to scene.camera. In first
    // person that means the saved position must remain at eye height, even
    // though getPlayerPose() returns a grounded body root in Walk Mode. Third
    // person and Flatland replace an offset/overhead camera with their player
    // anchor.
    const playerPose = (scene?.api?.getViewMode?.() === 'flatland'
        || scene?.api?.getCameraMode?.() === 'third')
        ? scene.api.getPlayerPose?.()
        : null;
    const posePosition = playerPose?.position;
    const positionSource = [posePosition?.x, posePosition?.y, posePosition?.z]
        .every(Number.isFinite)
        ? posePosition
        : camera.position;
    const position = {
        x: Number(positionSource.x),
        y: Number(positionSource.y),
        z: Number(positionSource.z)
    };
    if (!Object.values(position).every(Number.isFinite)) return null;
    const poseYaw = Number(playerPose?.rotation?.y);
    const yaw = Number.isFinite(poseYaw)
        ? THREE.MathUtils.radToDeg(poseYaw)
        : THREE.MathUtils.radToDeg(
            new THREE.Euler().setFromQuaternion(camera.quaternion, 'YXZ').y
        );
    if (!Number.isFinite(yaw)) return null;
    return {
        ...position,
        yaw: THREE.MathUtils.euclideanModulo(yaw + 180, 360) - 180
    };
}

export class SpaceSpawnPointComponentRuntime {
    constructor(context) {
        this.context = context;
        this.destroyed = false;
        this.gizmos = createComponentGizmoController(context, {
            // A space component has no object mesh; the scene root already is
            // the world frame these coordinates are authored in.
            host: () => context.grid.modules.get('core.scene')?.scene || null,
            build: ({ properties, componentId }) => {
                const { position, yaw } = spawnPointDestination(properties);
                const marker = createPoseMarkerGizmo({
                    radius: 0.6,
                    forward: forwardFromYawDegrees(yaw),
                    color: SPAWN_GIZMO_COLOR,
                    componentId
                });
                marker.position.set(position.x, position.y, position.z);
                return marker;
            }
        });
    }

    start() {
        if (this.context.target?.kind !== 'space') {
            throw new Error('Spawn Point requires a space host');
        }
        this.gizmos.refresh();
    }

    update() {
        // Editing the coordinates must not move someone who is already in the
        // space. The new point is applied only on the next space-enter event,
        // but the helper follows the authored value straight away.
        this.gizmos.refresh();
    }

    setEditorFocused() {
        this.gizmos.refresh();
    }

    handleEvent(eventName) {
        if (eventName !== 'space-enter' || this.destroyed) return false;
        return this._placeAtSpawn();
    }

    goToSpawn() {
        if (!allowSpaceTeleport(this.context.grid, 'spawn')) return false;
        return this._placeAtSpawn();
    }

    _placeAtSpawn() {
        if (this.destroyed) return false;
        const scene = this.context.grid.modules.get('core.scene');
        return teleportSceneCamera(
            scene,
            spawnPointDestination(this.context.getComponent()?.properties)
        );
    }

    async setCurrentLocation() {
        if (this.destroyed) return false;
        const scene = this.context.grid.modules.get('core.scene');
        const point = captureSceneCameraSpawnPoint(scene);
        if (!point) return false;
        const components = this.context.grid.modules.get('core.components');
        return await components?.api?.setComponentProperties?.(
            this.context.target,
            this.context.getComponent()?.id,
            point
        ) === true;
    }

    destroy() {
        this.destroyed = true;
        this.gizmos.destroy();
    }
}

export function createSpaceSpawnPointComponentDefinition() {
    return {
        type: 'space-spawn-point',
        version: 1,
        displayName: 'Spawn Point',
        description: 'Sets where people arrive in this space.',
        keywords: ['spawn', 'arrive', 'start', 'enter'],
        category: 'Navigation',
        targets: ['space'],
        allowMultiple: false,
        defaultProperties: {
            x: 0,
            y: 5,
            z: 10,
            yaw: 0,
            showGizmo: false
        },
        propertySchema: {
            x: { type: 'number', label: 'Position X', min: -MAX_COORDINATE, max: MAX_COORDINATE, step: 0.1 },
            y: { type: 'number', label: 'Position Y', min: -MAX_COORDINATE, max: MAX_COORDINATE, step: 0.1 },
            z: { type: 'number', label: 'Position Z', min: -MAX_COORDINATE, max: MAX_COORDINATE, step: 0.1 },
            yaw: { type: 'number', label: 'Facing yaw degrees', min: -36000, max: 36000, step: 1 },
            showGizmo: {
                type: 'boolean', label: 'Show spawn marker',
                description: 'Draws the landing ring and facing direction in the space. Shown automatically while this card is open.'
            }
        },
        actions: {
            'set-current-location': {
                displayName: 'Set to current location',
                execute: (runtime) => runtime.setCurrentLocation()
            },
            'go-to-spawn': {
                displayName: 'Go to spawn',
                execute: (runtime) => runtime.goToSpawn()
            }
        },
        runtimeControls: [
            {
                type: 'button',
                action: 'set-current-location',
                label: 'Set to current location',
                description: 'Capture your current position and facing direction as this space’s spawn point.',
                successMessage: 'Spawn point set to your current location',
                requiresWrite: true
            },
            {
                type: 'button',
                action: 'go-to-spawn',
                label: 'Go to spawn',
                description: 'Jump to this space’s spawn point without changing it.',
                successMessage: 'Moved to layer spawn'
            }
        ],
        createRuntime: (context) => new SpaceSpawnPointComponentRuntime(context)
    };
}
