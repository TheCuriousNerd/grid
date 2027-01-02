// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { AVATAR_DISC_CROUCH_DROP, normalizeAvatarModel, normalizeAvatarScale } from '../../../../shared/avatar-model.js';
import { PROCEDURAL_SKY_GLSL } from './ProceduralSkyShader.js';
import * as THREE from 'three';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import {
    createGridFloorGeometry,
    DEFAULT_GRID_FLOOR,
    gridFloorContains,
    gridFloorKey,
    normalizeGridFloor
} from './GridFloor.js';
export {
    MIN_SCENE_GRID_SIZE, MAX_SCENE_GRID_SIZE,
    MIN_SCENE_GRID_TILES, MAX_SCENE_GRID_TILES
} from './GridFloor.js';
import { composeMovementInput, projectMovementInput } from '../../../core/movementInput.js';
import { getSpaceUserMovementSettings } from '../spaces/SpaceUserPolicy.js';
import { AVATAR_DISC_CENTER_HEIGHT } from '../../../core/avatarDisc.js';
import { splitSerializedColor } from '../../../core/color.js';
import { DEFAULT_FLATLAND_MODEL_VIEW, FLATLAND_MODEL_VIEWS, FlatlandPresentationManager } from '../../../core/FlatlandPresentation.js';
import { keyboardEventTargetsInteractiveUI } from '../input/InputController.js';
import { createGaussianSplatRenderer } from '../assets/GaussianSplatSupport.js';
import { PLACED_WINDOW_PUNCH_LAYER } from '../ui/WindowManager.js';
import {
    normalizeCameraEffectConfig,
    PostProcessManager
} from './PostProcessManager.js';
import {
    CameraDirector,
    setLayerAwareRaycasterFromCamera
} from './CameraDirector.js';
import { BroadcastRenderer } from './BroadcastRenderer.js';
import { RenderFeatureManager } from './RenderFeatureManager.js';
import {
    PostProcessStack,
    PostProcessAssetManager,
    ShaderAssetManager,
    compileShaderAssetPlan
} from './ShaderAssetManager.js';
import {
    beginRendererInfoFrame,
    DEFAULT_RENDER_QUALITY,
    DEFAULT_SHADOW_QUALITY,
    endRendererInfoFrame,
    RENDER_QUALITY_SETTING,
    RenderQualityManager,
    SHADOW_QUALITY_OPTIONS,
    SHADOW_QUALITY_SETTING
} from './RenderQualityManager.js';
import {
    applyLookPreferences,
    INVERT_LOOK_Y_SETTING,
    LOOK_SENSITIVITY_SETTING,
    normalizeLookSensitivity
} from './LookPreferences.js';

export const DEFAULT_CAMERA_FOV = 75;
export const MIN_CAMERA_FOV = 30;
export const MAX_CAMERA_FOV = 120;
export const DEFAULT_FLATLAND_VIEW_HEIGHT = 20;
export const MIN_FLATLAND_VIEW_HEIGHT = 2;
export const MAX_FLATLAND_VIEW_HEIGHT = 250;
export const FLATLAND_PLACEMENT_SCREEN_FRACTION = 0.1;
export const MAX_FLATLAND_PLACEMENT_SCALE = 16;
export const FLATLAND_CAMERA_ALTITUDE = 250;
export const FLATLAND_CAMERA_FAR = 25000;
export const FLATLAND_SKYBOX_SIZE = 20000;
export const FLATLAND_SKYBOX_DEPTH = -1000;
export const FLATLAND_SKYBOX_IMAGE_HEIGHT = MAX_FLATLAND_VIEW_HEIGHT;
export const FLATLAND_WHEEL_ZOOM_RATE = 0.0015;
export const DEFAULT_WALK_EYE_HEIGHT = 1.7;
export const WALK_DOUBLE_TAP_MS = 300;
export const WALK_JUMP_SPEED = 5.5;
export const WALK_GRAVITY = -16;
export const WALK_MAX_PHYSICS_DELTA = 0.1;
export const WALK_PLAYER_RADIUS = 0.3;
export const WALK_STEP_HEIGHT = 0.45;
export const WALK_CROUCH_HEIGHT = 1.1;
export const WALK_CROUCH_SPEED = 0.4;
const walkBodyHeight = scene => scene?.crouching ? WALK_CROUCH_HEIGHT : DEFAULT_WALK_EYE_HEIGHT;
export const WALK_PLAYER_HALF_HEIGHT = Math.max(
    0,
    DEFAULT_WALK_EYE_HEIGHT / 2 - WALK_PLAYER_RADIUS
);

export const DEFAULT_THIRD_PERSON_POSITION_OFFSET = Object.freeze({
    x: 0,
    y: 0,
    z: 4
});
export const DEFAULT_THIRD_PERSON_ROTATION_OFFSET = Object.freeze({
    x: 0,
    y: 0,
    z: 0
});
export const MIN_THIRD_PERSON_DISTANCE = 0;
export const THIRD_PERSON_FIRST_PERSON_DISTANCE = 0.4;
export const CAMERA_MODE_TRANSITION_DURATION = 0.2;
export const THIRD_PERSON_WHEEL_OFFSET_SCALE = 0.0025;
export const MAX_THIRD_PERSON_DISTANCE = 50;
export const MAX_THIRD_PERSON_POSITION_OFFSET = 50;
export const MAX_THIRD_PERSON_ROTATION_OFFSET = 180;
// Position Z is the pull-back distance every third-person view has, so
// distance alone never counts as an aim offset for the targeting reticle;
// lateral/vertical position shifts and rotation on any axis do.
const THIRD_PERSON_AIM_POSITION_AXES = Object.freeze(['x', 'y']);
const THIRD_PERSON_AIM_ROTATION_AXES = Object.freeze(['x', 'y', 'z']);
// Both camera modes stop look input just shy of straight up/down. Crossing a
// pole rolls the view over and inverts every later look input, so first person
// and the third-person orbit share one limit.
export const MAX_LOOK_PITCH = THREE.MathUtils.degToRad(89.5);

export function normalizeFlatlandViewHeight(
    value,
    fallback = DEFAULT_FLATLAND_VIEW_HEIGHT
) {
    const missing = value === null || value === undefined
        || (typeof value === 'string' && value.trim() === '');
    const numeric = missing ? NaN : Number(value);
    const safeFallback = Number.isFinite(Number(fallback))
        ? Number(fallback)
        : DEFAULT_FLATLAND_VIEW_HEIGHT;
    return THREE.MathUtils.clamp(
        Number.isFinite(numeric) ? numeric : safeFallback,
        MIN_FLATLAND_VIEW_HEIGHT,
        MAX_FLATLAND_VIEW_HEIGHT
    );
}

export function updateFlatlandCameraProjection(camera, viewHeight, aspect = 1) {
    if (!camera?.isOrthographicCamera) return false;
    const height = normalizeFlatlandViewHeight(viewHeight);
    const safeAspect = Number.isFinite(Number(aspect)) && Number(aspect) > 0
        ? Number(aspect)
        : 1;
    const halfHeight = height / 2;
    const halfWidth = halfHeight * safeAspect;
    camera.left = -halfWidth;
    camera.right = halfWidth;
    camera.top = halfHeight;
    camera.bottom = -halfHeight;
    camera.updateProjectionMatrix();
    return true;
}

/** Wheel travel in pixels, bounded so one event cannot jump the view. */
function wheelPixels(event) {
    const rawDelta = Number(event?.deltaY);
    if (!Number.isFinite(rawDelta)) return 0;
    const modeScale = event.deltaMode === 1
        ? 16
        : event.deltaMode === 2
            ? Math.max(1, globalThis.window?.innerHeight || 800)
            : 1;
    return THREE.MathUtils.clamp(rawDelta * modeScale, -240, 240);
}

function wheelZoomFlatland(scene, delta, clientX, clientY) {
    scene._zoomFlatlandAt(normalizeFlatlandViewHeight(
        scene.flatlandViewHeight * Math.exp(delta * FLATLAND_WHEEL_ZOOM_RATE),
        scene.flatlandViewHeight
    ), clientX, clientY);
    scene._scheduleFlatlandViewHeightPersist();
    return true;
}

export function flatlandPlacementScaleMultiplier(viewHeight) {
    return THREE.MathUtils.clamp(
        normalizeFlatlandViewHeight(viewHeight) * FLATLAND_PLACEMENT_SCREEN_FRACTION,
        1,
        MAX_FLATLAND_PLACEMENT_SCALE
    );
}

export function getSceneMovementSettings(scene) {
    const base = finiteWalkNumber(scene?.moveSpeed, 6, 0);
    const sprint = base * finiteWalkNumber(scene?.sprintMultiplier, 2.5, 0);
    return getSpaceUserMovementSettings(scene?.grid, {
        movementSpeed: base, sprintSpeed: sprint, crouchSpeed: base * WALK_CROUCH_SPEED,
        flySpeed: base, flySprintSpeed: sprint, jumpSpeed: WALK_JUMP_SPEED,
        gravity: -WALK_GRAVITY, movementAcceleration: 10
    });
}

function scaledPlacementVector(value, multiplier) {
    return {
        x: (Number.isFinite(Number(value?.x)) ? Number(value.x) : 1) * multiplier,
        y: (Number.isFinite(Number(value?.y)) ? Number(value.y) : 1) * multiplier,
        z: (Number.isFinite(Number(value?.z)) ? Number(value.z) : 1) * multiplier
    };
}

export function prepareFlatlandPlacementData(data, multiplier) {
    const factor = Number(multiplier);
    if (!data || typeof data !== 'object'
        || !Number.isFinite(factor) || factor <= 0 || factor === 1) {
        return data;
    }
    return {
        ...data,
        scale: scaledPlacementVector(data.scale, factor)
    };
}

export function prepareFlatlandPlacementGraph(records, multiplier) {
    const factor = Number(multiplier);
    if (!Array.isArray(records) || !records.length
        || !Number.isFinite(factor) || factor <= 0 || factor === 1) return records;
    const anchor = records[0]?.data?.position;
    if (![anchor?.x, anchor?.y, anchor?.z].every((value) => Number.isFinite(Number(value)))) {
        return records;
    }
    return records.map((record) => {
        const data = record?.data;
        const position = data?.position;
        if (!data || ![position?.x, position?.y, position?.z]
            .every((value) => Number.isFinite(Number(value)))) return record;
        return {
            ...record,
            data: {
                ...data,
                position: {
                    x: Number(anchor.x) + (Number(position.x) - Number(anchor.x)) * factor,
                    y: Number(anchor.y) + (Number(position.y) - Number(anchor.y)) * factor,
                    z: Number(anchor.z) + (Number(position.z) - Number(anchor.z)) * factor
                },
                scale: scaledPlacementVector(data.scale, factor)
            }
        };
    });
}

export function flatlandYawFromMotion(x, z, fallback = 0) {
    const motionX = Number(x);
    const motionZ = Number(z);
    if (!Number.isFinite(motionX) || !Number.isFinite(motionZ)
        || Math.hypot(motionX, motionZ) <= 1e-9) return Number(fallback) || 0;
    // Grid's neutral forward is world -Z. Match the yaw a spatial avatar would
    // use to face the same planar motion direction.
    const yaw = Math.atan2(-motionX, -motionZ);
    return Object.is(yaw, -0) ? 0 : yaw;
}

/**
 * Resolve the viewer-local origin and facing used by positionless placement.
 * Flatland's navigation camera is overhead, so its world ray is not a useful
 * spawn direction; use the grounded player pose instead. Other modes retain
 * the active interaction-camera behavior.
 */
export function resolveScenePlacementPose(sceneModule, {
    distance = 3,
    minY = 0.5
} = {}) {
    if (!sceneModule) return null;
    const safeDistance = THREE.MathUtils.clamp(
        Number.isFinite(Number(distance)) ? Number(distance) : 3,
        0,
        1000
    );
    const safeMinY = Number.isFinite(Number(minY)) ? Number(minY) : 0.5;
    const flatland = sceneModule.api?.getViewMode?.() === 'flatland'
        || sceneModule.viewMode === 'flatland';
    const origin = new THREE.Vector3();
    const direction = new THREE.Vector3();
    let source = 'interaction-camera';

    if (flatland) {
        const pose = sceneModule.api?.getPlayerPose?.();
        if (!pose?.position) return null;
        origin.set(
            Number(pose.position.x) || 0,
            Number(pose.position.y) || 0,
            Number(pose.position.z) || 0
        );
        const yaw = Number(pose.rotation?.y) || 0;
        direction.set(-Math.sin(yaw), 0, -Math.cos(yaw));
        source = 'flatland-player';
    } else {
        const camera = sceneModule.api?.getInteractionCamera?.()
            || sceneModule.renderCamera
            || sceneModule.navigationCamera
            || sceneModule.camera;
        if (!camera?.position || typeof camera.getWorldDirection !== 'function') return null;
        camera.updateMatrixWorld?.(true);
        if (typeof camera.getWorldPosition === 'function') camera.getWorldPosition(origin);
        else origin.copy(camera.position);
        camera.getWorldDirection(direction);
    }

    if (direction.lengthSq() <= 1e-12) direction.set(0, 0, -1);
    else direction.normalize();
    if (Math.abs(direction.x) < 1e-12) direction.x = 0;
    if (Math.abs(direction.y) < 1e-12) direction.y = 0;
    if (Math.abs(direction.z) < 1e-12) direction.z = 0;
    const position = origin.clone().addScaledVector(direction, safeDistance);
    position.y = Math.max(position.y, safeMinY);
    return {
        source,
        origin: { x: origin.x, y: origin.y, z: origin.z },
        direction: { x: direction.x, y: direction.y, z: direction.z },
        position: { x: position.x, y: position.y, z: position.z },
        rotation: {
            x: 0,
            y: Math.atan2(origin.x - position.x, origin.z - position.z),
            z: 0
        }
    };
}

export function avatarCameraHeightKey(avatarModel) {
    const model = normalizeAvatarModel(avatarModel);
    return model.kind === 'vrm' ? `vrm:${model.hash}` : 'disc';
}

export function normalizeAvatarCameraHeightOffsets(value) {
    const result = {};
    for (const [key, height] of Object.entries(value && typeof value === 'object' ? value : {})) {
        if ((key === 'disc' || /^vrm:[a-f0-9]{64}$/.test(key))
            && typeof height === 'number' && Number.isFinite(height)) {
            result[key] = normalizeThirdPersonPositionOffset({ y: height }).y;
        }
    }
    return result;
}

export function normalizeAvatarOrbitOrigins(value) {
    const result = {};
    for (const [key, height] of Object.entries(value && typeof value === 'object' ? value : {})) {
        if (/^vrm:[a-f0-9]{64}$/.test(key) && typeof height === 'number' && Number.isFinite(height)) {
            result[key] = THREE.MathUtils.clamp(height, 0, MAX_THIRD_PERSON_POSITION_OFFSET);
        }
    }
    return result;
}

function constrainThirdPersonCamera(scene, origin) {
    const physics = scene.grid?.modules?.get?.('core.physics')?.api;
    if (!physics?.capsuleCast) return;
    const camera = scene.camera;
    const direction = (scene._cameraCastDirection || new THREE.Vector3())
        .subVectors(camera.position, origin);
    const distance = direction.length();
    if (distance < 1e-6) return;

    // Enclose the near plane corners. A zero-length capsule gives us a sphere
    // with the controller's escape policy when already touching a surface.
    const halfHeight = camera.near * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / camera.zoom;
    const radius = Math.max(0.1, Math.hypot(camera.near, halfHeight, halfHeight * camera.aspect));
    // The physics service samples at most 128 steps. Split long orbits so
    // consecutive samples still overlap even across a paper-thin wall.
    direction.divideScalar(distance);
    const start = scene._cameraCastStart || new THREE.Vector3();
    for (let travel = 0; travel < distance; travel += radius * 100) {
        start.copy(origin).addScaledVector(direction, travel);
        const [hit] = physics.capsuleCast({
            a: start, b: start, radius, direction, distance: Math.min(distance - travel, radius * 100),
            initialOverlap: 'escape', triggers: 'exclude', maxResults: 1
        });
        if (hit) {
            camera.position.copy(origin).addScaledVector(direction, Math.max(0, travel + hit.distance - 0.005));
            break;
        }
    }
}

function getAvatarCameraScale(scene) {
    return scene?.avatarCameraKey?.startsWith('vrm:') ? normalizeAvatarScale(scene.avatarCameraScale) : 1;
}

function getAvatarCameraHeightOffset(scene) {
    return (Number(scene?.thirdPersonPositionOffset?.y) || 0) * getAvatarCameraScale(scene);
}

export function getAvatarOrbitOriginHeight(scene, { posture = true } = {}) {
    // Origins and Y offsets are stored at 1×, so repeated scale changes and
    // reloads cannot accumulate rounding or overwrite the calibrated height.
    const height = (scene?.avatarOrbitOrigins?.[scene.avatarCameraKey] ?? AVATAR_DISC_CENTER_HEIGHT) * getAvatarCameraScale(scene);
    const amount = posture ? THREE.MathUtils.clamp(Number(scene?.crouchAmount) || 0, 0, 1) : 0;
    // Capturing/resetting the orbit origin moves calibration between the origin
    // and Y offset. Crouch follows their total so that operation cannot move the
    // view or change the feet inferred from a first-person camera.
    const drop = scene?.avatarCameraKey?.startsWith('vrm:')
        ? Math.max(0, height + getAvatarCameraHeightOffset(scene)) * 0.22 : AVATAR_DISC_CROUCH_DROP;
    return height - amount * drop;
}

export function getFirstPersonCameraHeight(_walkMode = false, scene = null) {
    // VRM handoffs keep the orbit-center height as the eye origin. The
    // Identity Disk retains its disc-center origin. Neither camera offset
    // changes the player root or Walk Mode collision capsule.
    return getAvatarOrbitOriginHeight(scene) + (scene?.avatarCameraKey?.startsWith('vrm:')
        ? getAvatarCameraHeightOffset(scene) : 0);
}

/**
 * Visible empty handles are drawn through models, so their pick proxies take
 * the same priority over model bounds. Otherwise use the nearest entity surface,
 * falling back to selection chrome only when the cursor missed every entity.
 */
export function intersectEntityPickupTarget(raycaster, scene, sort = hits => hits, { selection = true } = {}) {
    const clickableObjects = [];
    const selectionOutlines = [];
    scene?.traverseVisible?.((object) => {
        if (!object.isMesh) return;
        if (object.userData.entityId) {
            clickableObjects.push(object);
        } else if (object.userData.selectionEntityId) {
            selectionOutlines.push(object);
        }
    });

    const entityHit = preferredEntityHit(sort(raycaster.intersectObjects(clickableObjects, false)));
    if (entityHit) return entityHit;
    return selection ? sort(raycaster.intersectObjects(selectionOutlines, false))[0] || null : null;
}

function preferredEntityHit(hits) {
    return hits.find(hit => hit.object.userData.emptyHelperPick) || hits[0] || null;
}

export const DEFAULT_SCENE_BACKGROUND_COLOR = '#111111';
export const DEFAULT_SCENE_LIGHTING = Object.freeze({
    hemisphereSkyColor: '#dde4ff',
    hemisphereGroundColor: '#30302a',
    hemisphereIntensity: 0.9,
    directionalColor: '#ffffff',
    directionalIntensity: 1.6,
    directionalPosition: Object.freeze({ x: 8, y: 14, z: 6 })
});
const DEFAULT_DIRECTIONAL_LIGHT_DISTANCE = Math.hypot(
    DEFAULT_SCENE_LIGHTING.directionalPosition.x,
    DEFAULT_SCENE_LIGHTING.directionalPosition.y,
    DEFAULT_SCENE_LIGHTING.directionalPosition.z
);
export const DEFAULT_SCENE_GRID = Object.freeze({
    showGrid: true,
    centerLineColor: '#444444',
    gridLineColor: '#222222',
    ...DEFAULT_GRID_FLOOR,
    showBackground: false,
    backgroundColor: '#111111'
});
export const DEFAULT_SCENE_ENVIRONMENT = Object.freeze({
    toneMapping: 'aces',
    exposure: 1,
    keyCastShadow: true,
    shadowCatcher: true,
    fog: Object.freeze({
        enabled: false,
        color: DEFAULT_SCENE_BACKGROUND_COLOR,
        near: 10,
        far: 120
    })
});
export const KEY_LIGHT_SHADOW = Object.freeze({
    mapSize: 2048,
    bias: -0.0005,
    normalBias: 0.02,
    cameraExtent: 60,
    cameraNear: 0.5,
    cameraFar: 150
});

// The key light is authorable anywhere in ±10000, so the shadow frustum must
// follow it: a fixed far plane silently drops every shadow once the light
// moves beyond it. Extent stays fixed (it bounds receiver coverage around the
// origin), far scales with the light's distance to its target.
export function fitKeyLightShadowCamera(light) {
    const camera = light?.shadow?.camera;
    if (!camera) return;
    const reach = light.position.distanceTo(light.target?.position || camera.position);
    camera.left = -KEY_LIGHT_SHADOW.cameraExtent;
    camera.right = KEY_LIGHT_SHADOW.cameraExtent;
    camera.top = KEY_LIGHT_SHADOW.cameraExtent;
    camera.bottom = -KEY_LIGHT_SHADOW.cameraExtent;
    camera.near = KEY_LIGHT_SHADOW.cameraNear;
    camera.far = Math.max(KEY_LIGHT_SHADOW.cameraFar, reach + KEY_LIGHT_SHADOW.cameraExtent * 2);
    camera.updateProjectionMatrix();
}

/**
 * Keep the live spatial skybox world-axis aligned while making its finite
 * helper geometry large enough for the active projection.
 *
 * Perspective cameras use a camera-centered unit cube. A spatial authored
 * orthographic camera expands that same lens-centered cube to its frustum.
 * Flatland uses a separate, world-origin planar backdrop below.
 */
export function updateLiveEquirectangularBackgroundTransform(mesh, camera) {
    if (!mesh?.matrixWorld || !camera?.matrixWorld) return false;
    let size = 1;
    if (camera.isOrthographicCamera) {
        const zoom = Number.isFinite(Number(camera.zoom)) && Number(camera.zoom) > 0
            ? Number(camera.zoom)
            : 1;
        const width = Math.abs(Number(camera.right) - Number(camera.left)) / zoom;
        const height = Math.abs(Number(camera.top) - Number(camera.bottom)) / zoom;
        size = Math.max(1, width, height) * 2;
    }
    mesh.matrixWorld.makeScale(size, size, size);
    mesh.matrixWorld.copyPosition(camera.matrixWorld);
    return true;
}

export function flatlandBackgroundTextureAspect(texture) {
    const image = texture?.image || texture?.source?.data || null;
    const width = Number(
        image?.videoWidth || image?.naturalWidth || image?.width
    );
    const height = Number(
        image?.videoHeight || image?.naturalHeight || image?.height
    );
    if (!(width > 0) || !(height > 0)) return 2;
    return THREE.MathUtils.clamp(width / height, 0.25, 4);
}

/**
 * Lay an equirectangular texture flat beneath the world canvas.
 *
 * Directional equirectangular sampling collapses toward a pole when viewed
 * straight down. Flatland instead displays the source pixels directly on a
 * horizontal plane centered at world X/Z (0, 0), preserving the source aspect
 * ratio and covering at least the full authorable grid extent on both axes.
 */
export function updateFlatlandBackgroundSurface(mesh, texture) {
    if (!mesh?.scale || !mesh?.position || !mesh?.rotation) return false;
    const aspect = flatlandBackgroundTextureAspect(texture);
    const width = FLATLAND_SKYBOX_SIZE * Math.max(1, aspect);
    const depth = FLATLAND_SKYBOX_SIZE * Math.max(1, 1 / aspect);
    mesh.position.set(0, FLATLAND_SKYBOX_DEPTH, 0);
    mesh.rotation.set(-Math.PI / 2, 0, 0);
    mesh.scale.set(width, depth, 1);
    const uv = mesh.geometry?.getAttribute?.('uv');
    if (uv?.count === 4) {
        // Keep the panorama recognizable at ordinary canvas scales instead of
        // stretching one copy across the full 20,000-unit helper. The source
        // fills the largest supported Flatland view around world origin; UVs
        // beyond that footprint clamp to its edge pixels, so the backdrop can
        // still cover the full authorable world without exposing a rectangle.
        const imageDepth = FLATLAND_SKYBOX_IMAGE_HEIGHT;
        const imageWidth = imageDepth * aspect;
        const uRadius = width / imageWidth / 2;
        const vRadius = depth / imageDepth / 2;
        uv.setXY(0, 0.5 - uRadius, 0.5 + vRadius);
        uv.setXY(1, 0.5 + uRadius, 0.5 + vRadius);
        uv.setXY(2, 0.5 - uRadius, 0.5 - vRadius);
        uv.setXY(3, 0.5 + uRadius, 0.5 - vRadius);
        uv.needsUpdate = true;
    }
    mesh.updateMatrixWorld?.(true);
    return true;
}

export function createFlatlandBackgroundSurface() {
    const material = new THREE.MeshBasicMaterial({
        name: 'GridFlatlandBackgroundMaterial',
        map: null,
        side: THREE.FrontSide,
        depthTest: true,
        depthWrite: false,
        fog: false,
        blending: THREE.NoBlending,
        toneMapped: true
    });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
    mesh.name = 'grid-flatland-background';
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.renderOrder = -1_000_000;
    mesh.raycast = () => {};
    mesh.layers.enableAll();
    updateFlatlandBackgroundSurface(mesh, null);
    return mesh;
}

export function isFlatlandBackgroundPresentationActive(sceneModule) {
    if (sceneModule?.viewMode !== 'flatland') return false;
    const director = sceneModule.cameraDirector;
    if (director?.isNavigationActive?.() === false) return false;
    if (sceneModule.renderCamera && sceneModule.flatlandCamera
        && sceneModule.renderCamera !== sceneModule.flatlandCamera) return false;
    return true;
}

export function isFlatlandObjectPresentationActive(sceneModule) {
    if (sceneModule?.viewMode !== 'flatland') return false;
    if (!sceneModule?.flatlandCamera) return false;
    return (sceneModule.renderCamera || sceneModule.navigationCamera)
        === sceneModule.flatlandCamera;
}

/**
 * Present the currently borrowed background texture for the active view mode.
 *
 * Three's scene.background is ideal for still skyboxes in perspective, while
 * animated media must use the direct-sampling cube. Flatland routes every
 * equirectangular texture through a world-origin plane so the source remains
 * legible from directly overhead instead of collapsing toward a panorama pole.
 */
export function syncSceneBackgroundPresentation(sceneModule) {
    const scene = sceneModule?.scene;
    if (!scene) return false;
    const texture = sceneModule._backgroundTexture?.isTexture
        ? sceneModule._backgroundTexture
        : null;
    const color = sceneModule._backgroundColor || splitSerializedColor(
        DEFAULT_SCENE_BACKGROUND_COLOR,
        DEFAULT_SCENE_BACKGROUND_COLOR
    );
    const flatlandTexture = !!texture
        && isFlatlandBackgroundPresentationActive(sceneModule);
    const liveTexture = !!texture
        && sceneModule._backgroundLive === true
        && !flatlandTexture;
    const liveSurface = sceneModule.liveEquirectangularBackground;
    const uniforms = liveSurface?.material?.uniforms;
    const flatlandSurface = sceneModule.flatlandBackgroundSurface;
    if (liveTexture && !uniforms?.tEquirect) return false;
    if (flatlandTexture && !flatlandSurface?.material) return false;
    if (uniforms?.tEquirect) {
        uniforms.tEquirect.value = liveTexture ? texture : null;
        uniforms.decodeVideoTexture.value = liveTexture
            && texture.isVideoTexture === true;
        liveSurface.visible = liveTexture;
    }
    if (flatlandSurface?.material) {
        const nextMap = flatlandTexture ? texture : null;
        if (flatlandSurface.material.map !== nextMap) {
            flatlandSurface.material.map = nextMap;
            flatlandSurface.material.needsUpdate = true;
        }
        flatlandSurface.visible = flatlandTexture;
        if (flatlandTexture) {
            updateFlatlandBackgroundSurface(flatlandSurface, texture);
        }
    }
    if (flatlandTexture || liveTexture) scene.background = null;
    else if (texture) scene.background = texture;
    else if (color.alpha < 1) scene.background = null;
    else scene.background = new THREE.Color(color.rgb);
    return true;
}

/**
 * Create the scene-owned direct-sampling equirectangular surface.
 *
 * Three r160 converts an EquirectangularReflectionMapping background to a
 * cubemap once and caches that conversion. That is ideal for still images but
 * freezes VideoTexture and repeatedly-updated GIF/APNG textures on their first
 * rendered frame. This box uses Three's own equirectangular sampling shader so
 * the original borrowed texture is sampled on every render instead.
 */
export function createLiveEquirectangularBackground() {
    const vertexShader = /* glsl */`
        varying vec3 vWorldDirection;

        #include <common>

        void main() {
            vWorldDirection = transformDirection(position, modelMatrix);
            vec4 viewPosition = modelViewMatrix * vec4(position, 1.0);
            gl_Position = projectionMatrix * viewPosition;
            // Keep the surface at the far plane. The very low renderOrder
            // normally draws it first, and far depth also prevents it from
            // overwriting an opaque object with an unusual group order.
            gl_Position.z = gl_Position.w;
        }
    `;
    const fragmentShader = /* glsl */`
        uniform sampler2D tEquirect;
        uniform bool decodeVideoTexture;

        varying vec3 vWorldDirection;
        #ifdef GRID_PROCEDURAL_SKY
        ${PROCEDURAL_SKY_GLSL}
        #endif
        #include <common>

        void main() {
            vec3 direction = normalize(vWorldDirection);
            vec4 texColor = texture2D(tEquirect, equirectUv(direction));

            // Browsers do not yet provide an sRGB GPU format for video
            // uploads, so mirror Three's map/background video decode here.
            if (decodeVideoTexture) {
                texColor = vec4(mix(
                    pow(texColor.rgb * 0.9478672986 + vec3(0.0521327014), vec3(2.4)),
                    texColor.rgb * 0.0773993808,
                    vec3(lessThanEqual(texColor.rgb, vec3(0.04045)))
                ), texColor.w);
            }

            #ifdef GRID_PROCEDURAL_SKY
                texColor = vec4(gridProceduralSky(direction),1.0);
            #endif
            gl_FragColor = texColor;
            #include <tonemapping_fragment>
            #include <colorspace_fragment>
        }
    `;
    const geometry = new THREE.BoxGeometry(1, 1, 1);
    geometry.deleteAttribute('normal');
    geometry.deleteAttribute('uv');
    const material = new THREE.ShaderMaterial({
        name: 'GridLiveEquirectangularBackgroundMaterial',
        uniforms: {
            tEquirect: { value: null },
            decodeVideoTexture: { value: false }
        },
        vertexShader,
        fragmentShader,
        side: THREE.BackSide,
        depthTest: true,
        depthFunc: THREE.LessEqualDepth,
        depthWrite: false,
        fog: false,
        blending: THREE.NoBlending,
        toneMapped: false
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'grid-live-equirectangular-background';
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.renderOrder = -1_000_000;
    mesh.raycast = () => {};
    mesh.layers.enableAll();
    mesh.onBeforeRender = function onBeforeLiveBackgroundRender(renderer, scene, camera) {
        updateLiveEquirectangularBackgroundTransform(this, camera);
    };
    return mesh;
}

const MAX_LIGHT_INTENSITY = 100;
const MAX_LIGHT_POSITION = 10000;
const MAX_WALK_COLLIDER_SIZE = 10000;
const WALK_COLLISION_EPSILON = 1e-5;
const MIN_SCENE_EXPOSURE = 0.01;
const MAX_SCENE_EXPOSURE = 10;
const MAX_SCENE_FOG_DISTANCE = 100000;
const MIN_SCENE_FOG_SPAN = 0.01;
const SHADOW_CATCHER_OPACITY = 0.35;
// Slightly above the coplanar polygon-offset floor stack at y=0 so the
// transparent shadow surface can never depth-fight the grid layers.
const SHADOW_CATCHER_HEIGHT = 0.001;

function finiteWalkNumber(value, fallback, min = -Infinity, max = Infinity) {
    const numeric = Number(value);
    return Number.isFinite(numeric)
        ? THREE.MathUtils.clamp(numeric, min, max)
        : fallback;
}

/**
 * Normalize the world-space, renderer-free collider records lent to the scene
 * by component runtimes. These records intentionally contain only numbers and
 * booleans: they cannot participate in raycasting or retain entity resources.
 */
export function normalizeWalkCollider(value = {}) {
    const input = value && typeof value === 'object' ? value : {};
    const shape = input.shape === 'sphere' ? 'sphere' : 'box';
    const center = {
        x: finiteWalkNumber(input.center?.x, 0, -MAX_WALK_COLLIDER_SIZE, MAX_WALK_COLLIDER_SIZE),
        y: finiteWalkNumber(input.center?.y, 0, -MAX_WALK_COLLIDER_SIZE, MAX_WALK_COLLIDER_SIZE),
        z: finiteWalkNumber(input.center?.z, 0, -MAX_WALK_COLLIDER_SIZE, MAX_WALK_COLLIDER_SIZE)
    };
    const normalized = {
        shape,
        center,
        solid: input.solid !== false,
        walkable: input.walkable !== false,
        objectId: typeof input.objectId === 'string' ? input.objectId : null
    };
    if (shape === 'sphere') {
        normalized.radius = finiteWalkNumber(
            input.radius, 0.5, WALK_COLLISION_EPSILON, MAX_WALK_COLLIDER_SIZE);
    } else {
        normalized.halfSize = {
            x: finiteWalkNumber(
                input.halfSize?.x, 0.5, WALK_COLLISION_EPSILON, MAX_WALK_COLLIDER_SIZE),
            y: finiteWalkNumber(
                input.halfSize?.y, 0.5, WALK_COLLISION_EPSILON, MAX_WALK_COLLIDER_SIZE),
            z: finiteWalkNumber(
                input.halfSize?.z, 0.5, WALK_COLLISION_EPSILON, MAX_WALK_COLLIDER_SIZE)
        };
        if (input.rotation && typeof input.rotation === 'object') {
            const rotation = new THREE.Quaternion(
                finiteWalkNumber(input.rotation.x, 0, -1, 1),
                finiteWalkNumber(input.rotation.y, 0, -1, 1),
                finiteWalkNumber(input.rotation.z, 0, -1, 1),
                finiteWalkNumber(input.rotation.w, 1, -1, 1)
            ).normalize();
            normalized.rotation = { x: rotation.x, y: rotation.y, z: rotation.z, w: rotation.w };
        }
    }
    return normalized;
}

/**
 * Adapt the legacy Walk Mode record to the shared Tier 10 query contract.
 * Non-solid walkable records are tagged as one-way surfaces; the capsule
 * controller ignores those for upward/horizontal casts and accepts them while
 * descending. Records that are neither solid nor walkable have no query role.
 */
export function walkColliderPhysicsDescriptor(value, id) {
    const collider = normalizeWalkCollider(value);
    if (!collider.solid && !collider.walkable) return null;
    return {
        id: String(id),
        shape: collider.shape === 'sphere'
            ? { type: 'sphere', radius: collider.radius }
            : { type: 'box', halfExtents: { ...collider.halfSize } },
        position: { ...collider.center },
        ...(collider.rotation ? { rotation: { ...collider.rotation } } : {}),
        enabled: true,
        trigger: false,
        layers: 1,
        mask: 0xffff,
        configurationManaged: true,
        metadata: {
            objectId: collider.objectId,
            spatialKind: 'legacy-walk-collider',
            solid: collider.solid,
            walkable: collider.walkable,
            oneWayWalkable: !collider.solid && collider.walkable
        }
    };
}

function walkBoxAxes(collider) {
    const rotation = new THREE.Quaternion().copy(collider.rotation || new THREE.Quaternion());
    return [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)]
        .map((axis) => axis.applyQuaternion(rotation));
}

// Clip a vertical line against the rotated box's face planes. A horizontal
// radius expands the planes for head/body clearance without flattening slopes.
function walkBoxVerticalInterval(collider, x, z, radius = 0) {
    const axes = walkBoxAxes(collider);
    const half = [collider.halfSize.x, collider.halfSize.y, collider.halfSize.z];
    const dx = x - collider.center.x;
    const dz = z - collider.center.z;
    let min = -Infinity;
    let max = Infinity;
    for (let index = 0; index < 3; index++) {
        const axis = axes[index];
        const offset = axis.x * dx + axis.z * dz;
        const extent = half[index] + radius * Math.hypot(axis.x, axis.z);
        if (Math.abs(axis.y) < WALK_COLLISION_EPSILON) {
            if (Math.abs(offset) > extent + WALK_COLLISION_EPSILON) return null;
            continue;
        }
        const a = (-extent - offset) / axis.y;
        const b = (extent - offset) / axis.y;
        min = Math.max(min, Math.min(a, b));
        max = Math.min(max, Math.max(a, b));
        if (min > max + WALK_COLLISION_EPSILON) return null;
    }
    return { min: min + collider.center.y, max: max + collider.center.y };
}

function colliderSurfaceY(collider, x, z) {
    if (!collider.walkable) return null;
    const dx = x - collider.center.x;
    const dz = z - collider.center.z;
    if (collider.shape === 'sphere') {
        const horizontalSq = dx * dx + dz * dz;
        const radiusSq = collider.radius * collider.radius;
        if (horizontalSq > radiusSq) return null;
        return collider.center.y + Math.sqrt(Math.max(0, radiusSq - horizontalSq));
    }
    return walkBoxVerticalInterval(collider, x, z)?.max ?? null;
}

/** Highest supporting surface below maxY; -Infinity means there is no floor. */
export function computeWalkGroundY(colliders, x, z, maxY = Infinity, floor = DEFAULT_GRID_FLOOR) {
    const numericMax = Number(maxY);
    const ceiling = Number.isFinite(numericMax) ? numericMax : Infinity;
    let ground = ceiling >= -WALK_COLLISION_EPSILON && gridFloorContains(floor, x, z)
        ? 0 : -Infinity;
    for (const raw of colliders || []) {
        const collider = normalizeWalkCollider(raw);
        const surface = colliderSurfaceY(collider, x, z);
        if (surface === null || surface > ceiling + WALK_COLLISION_EPSILON) continue;
        if (surface > ground) ground = surface;
    }
    return ground;
}

/** Recover only a nearby supporting top with a clear head path and final body. */
export function computeWalkRecoveryGroundY({ x, z, feetY, height = DEFAULT_WALK_EYE_HEIGHT,
    maxRise = WALK_STEP_HEIGHT, maxDrop = 0.05, referenceHeight = height },
colliders, floor = DEFAULT_GRID_FLOOR) {
    if (![x, z, feetY, height, maxRise, maxDrop, referenceHeight].every(Number.isFinite)) return null;
    const normalized = [...(colliders || [])].map(normalizeWalkCollider);
    const headY = feetY + height;
    // One-way surfaces support a player already above them. Being inside their
    // non-solid volume must not become an upward snap or a new jump grant.
    const supports = normalized.filter(collider => collider.solid
        || (colliderSurfaceY(collider, x, z) ?? Infinity) <= feetY + WALK_COLLISION_EPSILON);
    const ground = computeWalkGroundY(supports, x, z,
        Math.min(feetY + Math.max(0, maxRise), feetY + Math.max(height, referenceHeight)), floor);
    if (!Number.isFinite(ground) || ground < feetY - Math.max(0, maxDrop)
        - WALK_COLLISION_EPSILON) return null;
    const nextHeadY = ground + height;
    // A scaled/calibrated camera can be higher than the fixed collision body.
    // A floor-authored camera teleport then puts that whole body below its
    // intended support. Only that supporting slab may be crossed on recovery;
    // other ceilings and the final body volume must still be clear.
    const headPath = ground > headY + WALK_COLLISION_EPSILON
        ? normalized.filter(collider => {
            const surface = colliderSurfaceY(collider, x, z);
            return surface === null || Math.abs(surface - ground) > WALK_COLLISION_EPSILON;
        }) : normalized;
    if (computeWalkCeilingY(headPath, x, z, headY, nextHeadY) !== null) return null;
    if (normalized.some(collider => colliderBlocksAt(collider, x, z,
        ground + WALK_COLLISION_EPSILON, nextHeadY - WALK_COLLISION_EPSILON,
        WALK_PLAYER_RADIUS, 0))) return null;
    return ground;
}

function recoverWalkSupport(scene, maxRise = WALK_STEP_HEIGHT, { cameraAuthored = false } = {}) {
    const position = scene._getMovementPosition?.() || scene.camera?.position;
    if (!position) return false;
    const cameraHeight = scene.cameraMode === 'third' ? 0 : getFirstPersonCameraHeight(true, scene);
    const height = walkBodyHeight(scene);
    const referenceHeight = cameraAuthored ? Math.max(height, getFirstPersonCameraHeight(true, scene)) : height;
    const ground = computeWalkRecoveryGroundY({ x: position.x, z: position.z,
        feetY: position.y - cameraHeight, height, referenceHeight,
        maxRise: cameraAuthored ? Math.max(maxRise, referenceHeight) : maxRise },
    scene.walkColliders?.values?.() || [], scene._gridFloorBounds);
    if (ground === null) return false;
    position.y = ground + cameraHeight;
    scene.walkGrounded = true;
    scene.walkVerticalVelocity = 0;
    return true;
}

function colliderCeilingY(collider, x, z, radius) {
    if (!collider.solid) return null;
    const dx = x - collider.center.x;
    const dz = z - collider.center.z;
    if (collider.shape === 'box') {
        return walkBoxVerticalInterval(collider, x, z, radius)?.min ?? null;
    }

    // The walking user is a vertical cylinder. Find the nearest point in the
    // player's horizontal head disc, then use the sphere's actual lower arc;
    // expanding the sphere vertically by the player radius would make low
    // ceilings block too early.
    const horizontalDistance = Math.hypot(dx, dz);
    const nearestDistance = Math.max(0, horizontalDistance - radius);
    if (nearestDistance > collider.radius) return null;
    return collider.center.y - Math.sqrt(Math.max(
        0,
        collider.radius * collider.radius - nearestDistance * nearestDistance
    ));
}

/** Lowest solid underside crossed by an upward head movement, or null. */
export function computeWalkCeilingY(
    colliders,
    x,
    z,
    previousHeadY,
    nextHeadY,
    radius = WALK_PLAYER_RADIUS
) {
    const start = finiteWalkNumber(previousHeadY, 0);
    const end = finiteWalkNumber(nextHeadY, start);
    if (end <= start + WALK_COLLISION_EPSILON) return null;
    const playerRadius = finiteWalkNumber(radius, WALK_PLAYER_RADIUS, 0.01, 10);
    let ceiling = Infinity;
    for (const raw of colliders || []) {
        const collider = normalizeWalkCollider(raw);
        const underside = colliderCeilingY(collider, x, z, playerRadius);
        if (underside === null
            || underside < start - WALK_COLLISION_EPSILON
            || underside > end + WALK_COLLISION_EPSILON) continue;
        if (underside < ceiling) ceiling = underside;
    }
    return Number.isFinite(ceiling) ? ceiling : null;
}

function colliderBlocksAt(collider, x, z, feetY, headY, radius, stepHeight) {
    if (!collider.solid) return false;
    const range = collider.shape === 'box'
        ? walkBoxVerticalInterval(collider, x, z, radius)
        : { min: collider.center.y - collider.radius, max: collider.center.y + collider.radius };
    if (!range) return false;
    if (headY <= range.min + WALK_COLLISION_EPSILON
        || feetY >= range.max - WALK_COLLISION_EPSILON) return false;

    const surface = colliderSurfaceY(collider, x, z)
        ?? (collider.shape === 'box' && collider.walkable ? range.max : null);
    if (surface !== null && surface <= feetY + stepHeight + WALK_COLLISION_EPSILON) {
        return false;
    }
    if (collider.shape === 'sphere') {
        return Math.hypot(x - collider.center.x, z - collider.center.z)
            < collider.radius + radius - WALK_COLLISION_EPSILON;
    }
    return true;
}

function colliderHorizontalPenetration(collider, x, z, feetY, headY, radius, stepHeight) {
    if (!colliderBlocksAt(collider, x, z, feetY, headY, radius, stepHeight)) return 0;
    if (collider.shape === 'sphere') {
        return Math.max(0, collider.radius + radius
            - Math.hypot(x - collider.center.x, z - collider.center.z));
    }
    const axes = walkBoxAxes(collider);
    const half = [collider.halfSize.x, collider.halfSize.y, collider.halfSize.z];
    const dy = (feetY + headY) / 2 - collider.center.y;
    let penetration = 0;
    for (let index = 0; index < 3; index++) {
        const axis = axes[index];
        const horizontal = Math.hypot(axis.x, axis.z);
        if (horizontal < WALK_COLLISION_EPSILON) continue;
        const offset = axis.x * (x - collider.center.x) + axis.y * dy
            + axis.z * (z - collider.center.z);
        const extent = half[index] + radius * horizontal
            + Math.abs(axis.y) * (headY - feetY) / 2;
        penetration += Math.max(0, extent - Math.abs(offset)) / horizontal;
    }
    return penetration;
}

/**
 * Resolve a horizontal walk step one axis at a time. Each axis advances in
 * radius-sized bounded increments, so ordinary frame hitches cannot tunnel
 * through thin bounds and the free axis can still slide along a wall.
 */
export function resolveWalkHorizontalMovement({
    previous,
    desired,
    feetY,
    eyeHeight = DEFAULT_WALK_EYE_HEIGHT,
    radius = WALK_PLAYER_RADIUS,
    stepHeight = WALK_STEP_HEIGHT
} = {}, colliders = []) {
    const startX = finiteWalkNumber(previous?.x, 0);
    const startZ = finiteWalkNumber(previous?.z, 0);
    const desiredX = finiteWalkNumber(desired?.x, startX);
    const desiredZ = finiteWalkNumber(desired?.z, startZ);
    const foot = finiteWalkNumber(feetY, 0);
    const playerHeight = finiteWalkNumber(eyeHeight, DEFAULT_WALK_EYE_HEIGHT, 0.1, 100);
    const playerRadius = finiteWalkNumber(radius, WALK_PLAYER_RADIUS, 0.01, 10);
    const step = finiteWalkNumber(stepHeight, WALK_STEP_HEIGHT, 0, 10);
    const normalized = [...(colliders || [])].map(normalizeWalkCollider);
    const head = foot + playerHeight;

    const advanceAxis = (start, end, sample) => {
        const distance = Math.abs(end - start);
        if (distance <= WALK_COLLISION_EPSILON) return { value: end, blocked: false };
        const count = Math.min(256, Math.max(1, Math.ceil(distance / Math.max(0.05, playerRadius / 2))));
        const initialPenetrations = normalized.map((collider) => sample(collider, start));
        let value = start;
        for (let index = 1; index <= count; index++) {
            const candidate = start + (end - start) * (index / count);
            const blocked = normalized.some((collider, colliderIndex) => {
                const penetration = sample(collider, candidate);
                if (penetration <= WALK_COLLISION_EPSILON) return false;
                const initial = initialPenetrations[colliderIndex];
                // A player who starts overlapped may move only while reducing
                // every existing penetration. New overlaps and movement toward
                // a collider's center remain blocked normally.
                return initial <= WALK_COLLISION_EPSILON
                    || penetration >= initial - WALK_COLLISION_EPSILON;
            });
            if (blocked) {
                return { value, blocked: true };
            }
            value = candidate;
        }
        return { value, blocked: false };
    };

    const xResult = advanceAxis(startX, desiredX, (collider, candidate) =>
        colliderHorizontalPenetration(
            collider, candidate, startZ, foot, head, playerRadius, step));
    const x = xResult.value;
    const zResult = advanceAxis(startZ, desiredZ, (collider, candidate) =>
        colliderHorizontalPenetration(
            collider, x, candidate, foot, head, playerRadius, step));
    const z = zResult.value;
    const blockedX = xResult.blocked;
    const blockedZ = zResult.blocked;

    return { x, z, blockedX, blockedZ };
}

export function resolveWalkRuntimeState(previousState, cameraY, { restoring = false } = {}) {
    const hasPreviousWalkMode = typeof previousState?.walkMode === 'boolean';
    const walkMode = hasPreviousWalkMode ? previousState.walkMode : false;
    let walkVerticalVelocity = Number.isFinite(previousState?.walkVerticalVelocity)
        ? previousState.walkVerticalVelocity
        : 0;
    const cameraHeight = getFirstPersonCameraHeight(true);
    let resolvedCameraY = Number.isFinite(cameraY) ? cameraY : cameraHeight;
    let walkGrounded = false;
    if (!walkMode) {
        walkVerticalVelocity = 0;
    } else if (restoring && Number.isFinite(cameraY)) {
        // A retained runtime pose may be falling beyond the finite grid or
        // standing on an authored platform below zero. Only initial spawn and
        // invalid camera recovery use the legacy floor clamp.
        walkGrounded = previousState?.walkGrounded === true && walkVerticalVelocity === 0;
    } else if (resolvedCameraY < cameraHeight
        || (resolvedCameraY <= cameraHeight && walkVerticalVelocity <= 0)) {
        resolvedCameraY = cameraHeight;
        walkVerticalVelocity = 0;
        walkGrounded = true;
    }
    return {
        hasPreviousWalkMode,
        walkMode,
        walkVerticalVelocity,
        walkGrounded,
        cameraY: resolvedCameraY
    };
}

function parseSceneColor(value) {
    if (value?.isColor) return `#${value.getHexString()}`;
    if (typeof value === 'number' && Number.isFinite(value)) {
        const hex = Math.round(THREE.MathUtils.clamp(value, 0, 0xffffff));
        return `#${hex.toString(16).padStart(6, '0')}`;
    }
    if (typeof value !== 'string') return null;
    const input = value.trim().toLowerCase();
    const shortHex = input.match(/^#?([0-9a-f]{3})$/i)?.[1];
    if (shortHex) {
        return `#${[...shortHex].map((digit) => `${digit}${digit}`).join('')}`;
    }
    const longHex = input.match(/^(?:#|0x)?([0-9a-f]{6}(?:[0-9a-f]{2})?)$/i)?.[1];
    return longHex ? `#${longHex}` : null;
}

export function normalizeSceneColor(value, fallback = DEFAULT_SCENE_BACKGROUND_COLOR) {
    return parseSceneColor(value)
        || parseSceneColor(fallback)
        || DEFAULT_SCENE_BACKGROUND_COLOR;
}

function normalizeFiniteNumber(value, fallback, min, max) {
    const numeric = typeof value === 'string' && value.trim() === ''
        ? NaN
        : Number(value);
    return Number.isFinite(numeric)
        ? THREE.MathUtils.clamp(numeric, min, max)
        : fallback;
}

export function normalizeSceneLighting(value = {}) {
    const lighting = value && typeof value === 'object' ? value : {};
    const position = lighting.directionalPosition
        && typeof lighting.directionalPosition === 'object'
        ? lighting.directionalPosition
        : {};
    const defaults = DEFAULT_SCENE_LIGHTING;
    let directionalPosition;
    if (lighting.directionalDirection && typeof lighting.directionalDirection === 'object') {
        const fallback = defaults.directionalPosition;
        const rawDirection = [
            Number(lighting.directionalDirection.x),
            Number(lighting.directionalDirection.y),
            Number(lighting.directionalDirection.z)
        ];
        const direction = rawDirection.every(Number.isFinite)
            ? rawDirection
            : [-fallback.x, -fallback.y, -fallback.z];
        let length = Math.hypot(...direction);
        if (length < 1e-8) {
            direction.splice(0, 3, -fallback.x, -fallback.y, -fallback.z);
            length = Math.hypot(...direction);
        }
        // Three's DirectionalLight shines from its position toward its target.
        // World-lighting authors think in terms of the direction the sun rays
        // travel, so place the light on the inverse normalized vector. Its
        // distance is deliberately fixed: it does not affect illumination and
        // only keeps the shadow-camera precision stable.
        directionalPosition = {
            x: -direction[0] / length * DEFAULT_DIRECTIONAL_LIGHT_DISTANCE,
            y: -direction[1] / length * DEFAULT_DIRECTIONAL_LIGHT_DISTANCE,
            z: -direction[2] / length * DEFAULT_DIRECTIONAL_LIGHT_DISTANCE
        };
    } else {
        directionalPosition = {
            x: normalizeFiniteNumber(
                position.x, defaults.directionalPosition.x,
                -MAX_LIGHT_POSITION, MAX_LIGHT_POSITION),
            y: normalizeFiniteNumber(
                position.y, defaults.directionalPosition.y,
                -MAX_LIGHT_POSITION, MAX_LIGHT_POSITION),
            z: normalizeFiniteNumber(
                position.z, defaults.directionalPosition.z,
                -MAX_LIGHT_POSITION, MAX_LIGHT_POSITION)
        };
    }
    return {
        hemisphereSkyColor: splitSerializedColor(normalizeSceneColor(
            lighting.hemisphereSkyColor, defaults.hemisphereSkyColor)).rgb,
        hemisphereGroundColor: splitSerializedColor(normalizeSceneColor(
            lighting.hemisphereGroundColor, defaults.hemisphereGroundColor)).rgb,
        hemisphereIntensity: normalizeFiniteNumber(
            lighting.hemisphereIntensity,
            defaults.hemisphereIntensity,
            0,
            MAX_LIGHT_INTENSITY
        ),
        directionalColor: splitSerializedColor(normalizeSceneColor(
            lighting.directionalColor, defaults.directionalColor)).rgb,
        directionalIntensity: normalizeFiniteNumber(
            lighting.directionalIntensity,
            defaults.directionalIntensity,
            0,
            MAX_LIGHT_INTENSITY
        ),
        directionalPosition
    };
}

export function applyMoonLight(light, value) {
    if (!light) return;
    light.intensity=normalizeFiniteNumber(value?.intensity,0,0,MAX_LIGHT_INTENSITY);
    const direction=Array.isArray(value?.direction) ? value.direction : [0,1,0];
    light.position.set(...direction.map((v,i)=>normalizeFiniteNumber(v,i===1?1:0,-1,1)));
    if (light.position.lengthSq()<1e-8) light.position.set(0,1,0);
    light.position.normalize().multiplyScalar(100);
    light.castShadow=value?.castShadow !== false && light.intensity>0.0001;
    fitKeyLightShadowCamera(light);
}

export function normalizeSceneEnvironment(value = {}) {
    const environment = value && typeof value === 'object' ? value : {};
    const fog = environment.fog && typeof environment.fog === 'object'
        ? environment.fog
        : {};
    const defaults = DEFAULT_SCENE_ENVIRONMENT;
    const near = normalizeFiniteNumber(
        fog.near, defaults.fog.near, 0, MAX_SCENE_FOG_DISTANCE);
    const far = normalizeFiniteNumber(
        fog.far, defaults.fog.far, 0, MAX_SCENE_FOG_DISTANCE);
    return {
        toneMapping: environment.toneMapping === 'none' ? 'none' : defaults.toneMapping,
        exposure: normalizeFiniteNumber(
            environment.exposure, defaults.exposure, MIN_SCENE_EXPOSURE, MAX_SCENE_EXPOSURE),
        keyCastShadow: environment.keyCastShadow !== false,
        shadowCatcher: environment.shadowCatcher !== false,
        fog: {
            enabled: fog.enabled === true,
            color: splitSerializedColor(normalizeSceneColor(
                fog.color, defaults.fog.color)).rgb,
            near,
            far: Math.max(far, near + MIN_SCENE_FOG_SPAN)
        }
    };
}

function applySceneEnvironment(sceneModule, value = {}) {
    const environment = normalizeSceneEnvironment(value);
    if (sceneModule.renderer) {
        sceneModule.renderer.toneMapping = environment.toneMapping === 'none'
            ? THREE.NoToneMapping
            : THREE.ACESFilmicToneMapping;
        sceneModule.renderer.toneMappingExposure = environment.exposure;
    }
    if (sceneModule.directionalLight) {
        sceneModule.directionalLight.castShadow = environment.keyCastShadow && sceneModule.directionalLight.intensity>0.0001;
    }
    if (sceneModule.shadowCatcher) {
        sceneModule._shadowCatcherEnabled = environment.shadowCatcher;
        sceneModule.shadowCatcher.visible = environment.shadowCatcher
            && sceneModule._gridFloorBounds?.floorEnabled !== false;
        // ShadowMaterial otherwise paints equally dark silhouettes even when a
        // celestial light fades to zero. Match the catcher to available light.
        const sun=sceneModule.directionalLight?.castShadow ? sceneModule.directionalLight.intensity : 0;
        const moon=sceneModule.moonLight?.castShadow ? sceneModule.moonLight.intensity : 0;
        if (sceneModule.shadowCatcher.material) sceneModule.shadowCatcher.material.opacity=
            SHADOW_CATCHER_OPACITY*Math.min(1,(sun+moon)/DEFAULT_SCENE_LIGHTING.directionalIntensity);
    }
    if (sceneModule.scene) {
        sceneModule.scene.fog = environment.fog.enabled
            ? new THREE.Fog(
                new THREE.Color(environment.fog.color),
                environment.fog.near,
                environment.fog.far
            )
            : null;
    }
    return environment;
}

export function normalizeSceneGrid(value = {}) {
    const grid = value && typeof value === 'object' ? value : {};
    return {
        showGrid: typeof grid.showGrid === 'boolean'
            ? grid.showGrid
            : DEFAULT_SCENE_GRID.showGrid,
        centerLineColor: normalizeSceneColor(
            grid.centerLineColor, DEFAULT_SCENE_GRID.centerLineColor),
        gridLineColor: normalizeSceneColor(
            grid.gridLineColor, DEFAULT_SCENE_GRID.gridLineColor),
        ...normalizeGridFloor(grid),
        showBackground: typeof grid.showBackground === 'boolean'
            ? grid.showBackground
            : DEFAULT_SCENE_GRID.showBackground,
        backgroundColor: normalizeSceneColor(
            grid.backgroundColor, DEFAULT_SCENE_GRID.backgroundColor)
    };
}

export function createSceneGridFloorMaterials() {
    return {
        background: new THREE.MeshBasicMaterial({
            color: DEFAULT_SCENE_GRID.backgroundColor,
            side: THREE.DoubleSide,
            depthTest: true,
            depthWrite: true,
            polygonOffset: true,
            polygonOffsetFactor: 2,
            polygonOffsetUnits: 2
        }),
        texture: new THREE.MeshBasicMaterial({
            color: 0xffffff,
            side: THREE.DoubleSide,
            transparent: true,
            alphaTest: 0.001,
            depthTest: true,
            depthWrite: true,
            polygonOffset: true,
            polygonOffsetFactor: 1,
            polygonOffsetUnits: 1
        })
    };
}

export function createSceneGridLineMaterial() {
    return new THREE.ShaderMaterial({
        vertexShader: `
            attribute vec3 color;
            attribute float alpha;
            varying vec3 vColor;
            varying float vAlpha;
            void main() {
                vColor = color;
                vAlpha = alpha;
                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            }
        `,
        fragmentShader: `
            varying vec3 vColor;
            varying float vAlpha;
            void main() {
                gl_FragColor = vec4(vColor, vAlpha);
                #include <colorspace_fragment>
            }
        `,
        transparent: true,
        depthTest: true,
        depthWrite: false,
        toneMapped: false
    });
}

export function createSceneGridGeometry(value = {}) {
    const appearance = normalizeSceneGrid(value);
    const positions = [];
    const colors = [];
    const alphas = [];
    const halfSize = appearance.size / 2;
    const step = appearance.size / appearance.tileCount;
    // With an odd tile count, zero lies between the two middle boundaries.
    // Only even tile counts have a line exactly on each center axis.
    const centerGroup = appearance.tileCount % 2 === 0
        ? appearance.tileCount / 2
        : -1;
    const centerColor = splitSerializedColor(
        appearance.centerLineColor,
        DEFAULT_SCENE_GRID.centerLineColor
    );
    const lineColor = splitSerializedColor(
        appearance.gridLineColor,
        DEFAULT_SCENE_GRID.gridLineColor
    );
    const centerThreeColor = new THREE.Color(centerColor.rgb);
    const lineThreeColor = new THREE.Color(lineColor.rgb);

    for (let group = 0; group <= appearance.tileCount; group++) {
        const offset = -halfSize + group * step;
        const extent = appearance.circular
            ? Math.sqrt(Math.max(0, halfSize * halfSize - offset * offset))
            : halfSize;
        positions.push(
            -extent, 0, offset,
            extent, 0, offset,
            offset, 0, -extent,
            offset, 0, extent
        );
        const authored = group === centerGroup ? centerThreeColor : lineThreeColor;
        const alpha = group === centerGroup ? centerColor.alpha : lineColor.alpha;
        for (let vertex = 0; vertex < 4; vertex++) {
            colors.push(authored.r, authored.g, authored.b);
            alphas.push(alpha);
        }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geometry.setAttribute('alpha', new THREE.Float32BufferAttribute(alphas, 1));
    geometry.computeBoundingSphere();
    return geometry;
}

function applyGridHelperColors(helper, centerLineColor, gridLineColor) {
    const colors = helper?.geometry?.getAttribute?.('color');
    const alphas = helper?.geometry?.getAttribute?.('alpha');
    if (!colors || colors.itemSize !== 3 || colors.count < 4) return false;
    const groupCount = Math.floor(colors.count / 4);
    const tileCount = groupCount - 1;
    const centerGroup = tileCount % 2 === 0 ? tileCount / 2 : -1;
    const centerValue = splitSerializedColor(centerLineColor, DEFAULT_SCENE_GRID.centerLineColor);
    const lineValue = splitSerializedColor(gridLineColor, DEFAULT_SCENE_GRID.gridLineColor);
    const center = new THREE.Color(centerValue.rgb);
    const line = new THREE.Color(lineValue.rgb);
    for (let group = 0; group < groupCount; group++) {
        const color = group === centerGroup ? center : line;
        const alpha = group === centerGroup ? centerValue.alpha : lineValue.alpha;
        const offset = group * 4;
        for (let vertex = 0; vertex < 4; vertex++) {
            colors.setXYZ(offset + vertex, color.r, color.g, color.b);
            alphas?.setX?.(offset + vertex, alpha);
        }
    }
    colors.needsUpdate = true;
    if (alphas) alphas.needsUpdate = true;
    return true;
}

function createInfiniteGridLines(geometry) {
    const mesh = new THREE.Mesh(geometry, new THREE.ShaderMaterial({
        uniforms: {
            tiles: { value: 1 },
            lineTint: { value: new THREE.Vector4() },
            centerTint: { value: new THREE.Vector4() }
        },
        vertexShader: `
            varying vec2 patchUv;
            varying vec2 worldXZ;
            void main() {
                patchUv = uv;
                worldXZ = (modelMatrix * vec4(position, 1.0)).xz;
                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            }
        `,
        fragmentShader: `
            varying vec2 patchUv;
            varying vec2 worldXZ;
            uniform float tiles;
            uniform vec4 lineTint;
            uniform vec4 centerTint;
            void main() {
                vec2 cell = patchUv * tiles;
                vec2 footprint = max(fwidth(cell), vec2(0.000001));
                vec2 dist = abs(fract(cell + 0.5) - 0.5) / footprint;
                // Fade each direction before its lines become subpixel.
                vec2 lines = (1.0 - smoothstep(vec2(0.0), vec2(1.0), dist))
                    * (1.0 - smoothstep(vec2(0.25), vec2(0.75), footprint));
                float center = 0.0;
                if (mod(tiles, 2.0) == 0.0) {
                    vec2 axis = abs(worldXZ) / max(fwidth(worldXZ), vec2(0.000001));
                    center = 1.0 - step(1.0, min(axis.x, axis.y));
                }
                gl_FragColor = mix(lineTint, centerTint, center);
                gl_FragColor.a *= max(lines.x, lines.y);
                #include <colorspace_fragment>
            }
        `,
        side: THREE.DoubleSide, transparent: true, depthWrite: false, toneMapped: false
    }));
    mesh.rotation.x = -Math.PI / 2;
    mesh.name = 'grid-scene-grid';
    mesh.raycast = () => {};
    return mesh;
}

function configureInfiniteFloor(scene, appearance) {
    if (appearance.infinite) {
        if (!scene.infiniteGridLines) {
            scene.infiniteGridLines = createInfiniteGridLines(scene.gridFloorGeometry);
            scene.scene.add(scene.infiniteGridLines);
        }
        const lines = scene.infiniteGridLines;
        lines.geometry = scene.gridFloorGeometry;
        lines.visible = appearance.floorEnabled && appearance.showGrid;
        const uniforms = lines.material.uniforms;
        uniforms.tiles.value = appearance.tileCount;
        for (const [key, tint] of [['centerLineColor', uniforms.centerTint], ['gridLineColor', uniforms.lineTint]]) {
            const { rgb, alpha } = splitSerializedColor(appearance[key], DEFAULT_SCENE_GRID[key]);
            const color = new THREE.Color(rgb);
            tint.value.set(color.r, color.g, color.b, alpha);
        }
    } else if (scene.infiniteGridLines) {
        scene.infiniteGridLines.removeFromParent();
        scene.infiniteGridLines.material.dispose();
        scene.infiniteGridLines = null;
    }

    // Snap to whole pattern periods for each view, including secondary cameras.
    // Three computes the model-view matrix immediately after onBeforeRender.
    const size = appearance.size;
    function followCamera(renderer, world, camera) {
        const elements = camera.matrixWorld.elements;
        this.position.x = Math.round(elements[12] / size) * size;
        this.position.z = Math.round(elements[14] / size) * size;
        this.updateMatrixWorld();
    }
    for (const layer of [scene.gridFloorTexture, scene.gridFloorBackground, scene.shadowCatcher, scene.infiniteGridLines]) {
        if (!layer) continue;
        layer.frustumCulled = !appearance.infinite;
        layer.onBeforeRender = appearance.infinite ? followCamera : THREE.Object3D.prototype.onBeforeRender;
        if (!appearance.infinite) layer.position.set(0, layer.position.y, 0);
    }
}

function ensureSceneGridGeometry(sceneModule, appearance) {
    const lineKey = `${appearance.size}:${appearance.tileCount}:${appearance.circular}`;
    if (sceneModule._gridLineGeometryKey !== lineKey) {
        const previous = sceneModule.gridHelper.geometry;
        sceneModule.gridHelper.geometry = createSceneGridGeometry(appearance);
        sceneModule._gridLineGeometryKey = lineKey;
        previous?.dispose?.();
    }
    // Circle segment count tracks tile density, while square floor geometry
    // depends only on side length.
    const floorKey = appearance.infinite ? `infinite:${appearance.size}` : gridFloorKey(appearance);
    if (sceneModule._gridFloorGeometryKey !== floorKey) {
        const previous = sceneModule.gridFloorGeometry;
        const geometry = createGridFloorGeometry(appearance);
        sceneModule.gridFloorGeometry = geometry;
        sceneModule.gridFloorBackground.geometry = geometry;
        sceneModule.gridFloorTexture.geometry = geometry;
        if (sceneModule.shadowCatcher) sceneModule.shadowCatcher.geometry = geometry;
        sceneModule._gridFloorGeometryKey = floorKey;
        previous?.dispose?.();
    }
}

function applySceneGridResources(sceneModule, value = {}) {
    const appearance = normalizeSceneGrid(value);
    const texture = value?.texture?.isTexture ? value.texture : null;
    ensureSceneGridGeometry(sceneModule, appearance);
    configureInfiniteFloor(sceneModule, appearance);
    sceneModule.gridHelper.visible = !appearance.infinite && appearance.floorEnabled && appearance.showGrid;
    applyGridHelperColors(
        sceneModule.gridHelper,
        appearance.centerLineColor,
        appearance.gridLineColor
    );
    sceneModule.gridFloorBackground.visible = appearance.floorEnabled && appearance.showBackground;
    const background = splitSerializedColor(
        appearance.backgroundColor,
        DEFAULT_SCENE_GRID.backgroundColor
    );
    const backgroundMaterial = sceneModule.gridFloorBackground.material;
    backgroundMaterial.color.set(background.rgb);
    backgroundMaterial.opacity = background.alpha;
    backgroundMaterial.transparent = background.alpha < 1;
    backgroundMaterial.depthWrite = background.alpha >= 1;
    backgroundMaterial.needsUpdate = true;
    const textureMaterial = sceneModule.gridFloorTexture.material;
    if (textureMaterial.map !== texture) {
        textureMaterial.map = texture;
        textureMaterial.needsUpdate = true;
    }
    // A floor shader draws on the same surface, so it keeps that surface
    // rendered even when no image is assigned. Without the request the mesh
    // would stay hidden and an image-less shader would have nothing to shade.
    sceneModule.gridFloorTexture.visible = appearance.floorEnabled && (!!texture || value?.surface === true);
    if (sceneModule.shadowCatcher) {
        sceneModule.shadowCatcher.visible = appearance.floorEnabled
            && (sceneModule._shadowCatcherEnabled ?? DEFAULT_SCENE_ENVIRONMENT.shadowCatcher);
    }
    const previousFloor = sceneModule._gridFloorBounds;
    sceneModule._gridFloorBounds = normalizeGridFloor(appearance);
    if (gridFloorKey(previousFloor) !== gridFloorKey(appearance)
        || normalizeGridFloor(previousFloor).floorEnabled !== appearance.floorEnabled) {
        sceneModule.grid?.modules?.emit?.('scene:grid-changed', { ...sceneModule._gridFloorBounds });
    }
    return appearance;
}

export function normalizeCameraFov(value, fallback = DEFAULT_CAMERA_FOV) {
    const normalizedFallback = Number.isFinite(Number(fallback))
        ? Number(fallback)
        : DEFAULT_CAMERA_FOV;
    const numeric = typeof value === 'string' && value.trim() === ''
        ? NaN
        : Number(value);
    const candidate = Number.isFinite(numeric) ? numeric : normalizedFallback;
    return Math.round(THREE.MathUtils.clamp(candidate, MIN_CAMERA_FOV, MAX_CAMERA_FOV));
}

function normalizeThirdPersonAxis(value, fallback, min, max) {
    const numeric = typeof value === 'string' && value.trim() === ''
        ? NaN
        : Number(value);
    if (!Number.isFinite(numeric)) return fallback;
    return Math.round(THREE.MathUtils.clamp(numeric, min, max) * 1000) / 1000;
}

export function normalizeThirdPersonPositionOffset(
    value,
    fallback = DEFAULT_THIRD_PERSON_POSITION_OFFSET
) {
    const source = value && typeof value === 'object' ? value : {};
    const safeFallback = fallback && typeof fallback === 'object'
        ? fallback
        : DEFAULT_THIRD_PERSON_POSITION_OFFSET;
    return {
        x: normalizeThirdPersonAxis(
            source.x,
            Number(safeFallback.x) || 0,
            -MAX_THIRD_PERSON_POSITION_OFFSET,
            MAX_THIRD_PERSON_POSITION_OFFSET
        ),
        y: normalizeThirdPersonAxis(
            source.y,
            Number(safeFallback.y) || 0,
            -MAX_THIRD_PERSON_POSITION_OFFSET,
            MAX_THIRD_PERSON_POSITION_OFFSET
        ),
        z: normalizeThirdPersonAxis(
            source.z,
            Number.isFinite(Number(safeFallback.z))
                ? Number(safeFallback.z)
                : DEFAULT_THIRD_PERSON_POSITION_OFFSET.z,
            MIN_THIRD_PERSON_DISTANCE,
            MAX_THIRD_PERSON_DISTANCE
        )
    };
}

export function normalizeProfileThirdPersonPositionOffset(value) {
    const normalized = normalizeThirdPersonPositionOffset(value);
    // Profiles created before the camera-origin offset semantics inherited
    // Y=1.7 as an implicit default. Reinterpret that legacy value as zero while
    // preserving independently authored X/Z offsets.
    if (normalized.y === DEFAULT_WALK_EYE_HEIGHT) {
        return { ...normalized, y: 0 };
    }
    return normalized;
}

export function normalizeThirdPersonRotationOffset(
    value,
    fallback = DEFAULT_THIRD_PERSON_ROTATION_OFFSET
) {
    const source = value && typeof value === 'object' ? value : {};
    const safeFallback = fallback && typeof fallback === 'object'
        ? fallback
        : DEFAULT_THIRD_PERSON_ROTATION_OFFSET;
    const normalize = (axis) => normalizeThirdPersonAxis(
        source[axis],
        Number(safeFallback[axis]) || 0,
        -MAX_THIRD_PERSON_ROTATION_OFFSET,
        MAX_THIRD_PERSON_ROTATION_OFFSET
    );
    return { x: normalize('x'), y: normalize('y'), z: normalize('z') };
}

/**
 * Construct the one Spark renderer shared by the live world, but only after a
 * Gaussian asset is actually ready to attach. Concurrent callers share the
 * same initialization, and a scene reload disposes a renderer that finishes
 * against the replaced WebGL context instead of attaching stale resources.
 */
export async function ensureGaussianSplatRenderer(
    sceneModule,
    factory = createGaussianSplatRenderer
) {
    if (sceneModule?.gaussianSplatRenderer) return sceneModule.gaussianSplatRenderer;
    if (sceneModule?._gaussianSplatRendererPromise) {
        return await sceneModule._gaussianSplatRendererPromise;
    }
    const renderer = sceneModule?.renderer;
    const scene = sceneModule?.scene;
    if (!renderer || !scene) throw new Error('The live scene renderer is unavailable');
    const generation = sceneModule._gaussianSplatRendererGeneration || 0;

    const pending = (async () => {
        const shared = await factory(renderer);
        if (sceneModule._gaussianSplatRendererGeneration !== generation
            || sceneModule.renderer !== renderer
            || sceneModule.scene !== scene) {
            shared?.dispose?.();
            return null;
        }
        shared.name = 'grid-gaussian-splat-renderer';
        if (!shared.userData || typeof shared.userData !== 'object') shared.userData = {};
        shared.userData.gridPostProcessAuxiliaryExcluded = true;
        // WindowManager raycasts the source SplatMesh nodes for DOM input
        // occlusion. The shared full-screen renderer is only their draw pass
        // and must never be mistaken for world geometry.
        shared.userData.gridGaussianSplatRenderer = true;
        scene.add(shared);
        sceneModule.gaussianSplatRenderer = shared;
        return shared;
    })();
    sceneModule._gaussianSplatRendererPromise = pending;
    try {
        return await pending;
    } finally {
        if (sceneModule._gaussianSplatRendererPromise === pending) {
            sceneModule._gaussianSplatRendererPromise = null;
        }
    }
}

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        console.log('core.scene loading...');

        // Externally loaded modules can't use bare imports ('three'), so
        // the scene module publishes the THREE namespace it renders with.
        window.THREE = THREE;

        this.scene = new THREE.Scene();
        this._gaussianSplatRendererGeneration =
            (this._gaussianSplatRendererGeneration || 0) + 1;
        this._gaussianSplatRendererPromise = null;
        this.gaussianSplatRenderer = null;
        this.camera = new THREE.PerspectiveCamera(
            DEFAULT_CAMERA_FOV,
            window.innerWidth / window.innerHeight,
            0.1,
            1000
        );
        this.flatlandCamera = new THREE.OrthographicCamera(
            -DEFAULT_FLATLAND_VIEW_HEIGHT / 2,
            DEFAULT_FLATLAND_VIEW_HEIGHT / 2,
            DEFAULT_FLATLAND_VIEW_HEIGHT / 2,
            -DEFAULT_FLATLAND_VIEW_HEIGHT / 2,
            0.1,
            FLATLAND_CAMERA_FAR
        );
        this.flatlandCamera.up.set(0, 0, -1);
        this.navigationCamera = this.camera;
        this.renderCamera = this.camera;
        this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
        this.renderer.domElement.classList.add('grid-scene-canvas');
        const initialDevicePixelRatio = Number(window.devicePixelRatio) || 1;

        // Bootstrap with safe renderer defaults. Viewer-local render quality
        // replaces the pixel ratio and shadow mode after settings load below.
        this.renderer.setSize(window.innerWidth, window.innerHeight);
        this.renderer.setPixelRatio(initialDevicePixelRatio);
        this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
        this.renderer.toneMappingExposure = DEFAULT_SCENE_ENVIRONMENT.exposure;
        this.renderer.shadowMap.enabled = true;
        this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
        document.body.appendChild(this.renderer.domElement);

        // The composer remains completely lazy: until an active space applies
        // an effect, PostProcessManager.render() uses this renderer's original
        // direct path and allocates no render targets or passes. Read the local
        // opt-out before component runtimes can attach later in engine startup.
        this.postProcessManager = new PostProcessManager(
            this.renderer,
            this.scene,
            this.camera,
            {
                enabled: false,
                width: window.innerWidth,
                height: window.innerHeight,
                pixelRatio: initialDevicePixelRatio,
                getSharedTimeSeconds: () => {
                    const shared = this.grid.modules.get('core.components')?.api
                        ?.getSharedPresentationTime?.();
                    return shared?.synchronized === true
                        && Number.isFinite(Number(shared.time))
                        ? Number(shared.time)
                        : null;
                }
            }
        );
        let allowSpaceCameraEffects = true;
        let allowCustomShaders = false;
        let initialUserSettings = null;
        const storageApi = this.grid.modules.get('core.storage')?.api;
        try {
            initialUserSettings = await storageApi?.getUserSettings?.();
            allowSpaceCameraEffects = initialUserSettings?.allowSpaceCameraEffects !== false;
            allowCustomShaders = initialUserSettings?.allowCustomShaders === true;
        } catch { /* retain the safe default */ }
        this.postProcessManager.setAllowCustomShaders(allowCustomShaders);
        this.postProcessManager.setEnabled(allowSpaceCameraEffects);
        this.renderQualityManager = new RenderQualityManager({
            renderQuality: initialUserSettings?.[RENDER_QUALITY_SETTING]
                || DEFAULT_RENDER_QUALITY,
            shadowQuality: initialUserSettings?.[SHADOW_QUALITY_SETTING]
                || DEFAULT_SHADOW_QUALITY,
            devicePixelRatio: initialDevicePixelRatio,
            previousState: ctx?.previousState?.renderQuality || null
        });
        this._lastRenderMetrics = null;
        this._appliedRenderPixelRatio = null;
        this._appliedShadowQuality = null;
        this._renderQualityPending = false;
        this._applyRenderQuality('initial');
        this.renderFeatureManager = new RenderFeatureManager();
        this.shaderAssetManager = new ShaderAssetManager({
            compiler: async (asset, context = {}) => {
                const hasAuthoredSource = !!(
                    String(asset?.vertexBody || '').trim()
                    || String(asset?.fragmentBody || '').trim()
                );
                if (hasAuthoredSource && this.postProcessManager?.allowCustomShaders !== true) {
                    throw new Error(
                        'This shader asset is blocked by your local Custom shaders setting'
                    );
                }
                if (context.target && context.target !== 'surface-material') {
                    throw new Error(`Unsupported shader compilation target '${context.target}'`);
                }
                return compileShaderAssetPlan(asset);
            }
        });
        this.postProcessStack = new PostProcessStack();
        this.postProcessAssetManager = new PostProcessAssetManager();
        this._postProcessStackOwner = null;
        this._postProcessStackHandles = [];
        this._cameraEffectState = null;
        this._postProcessCompositeOwner = Symbol('core.scene:post-process-composite');
        this.cameraDirector = new CameraDirector({
            navigationCamera: this.navigationCamera,
            automaticConsent: initialUserSettings?.allowAuthoredCameras === true,
            onCameraChange: (camera, state) => {
                this.renderCamera = camera || this.navigationCamera;
                if (!isFlatlandObjectPresentationActive(this)) {
                    this.flatlandPresentationManager?.restoreAll?.();
                }
                this.postProcessManager?.setCamera?.(this.renderCamera);
                syncSceneBackgroundPresentation(this);
                this.grid.modules.emit('camera:active-changed', {
                    ...state,
                    camera: this.renderCamera
                });
            },
            onStateChange: (state) => this.grid.modules.emit('camera:director-state', state)
        });
        this.broadcastRenderer = new BroadcastRenderer({
            resolveScene: () => this,
            previousState: ctx?.previousState?.broadcast || null,
            punchLayer: PLACED_WINDOW_PUNCH_LAYER,
            onStateChange: (state) => this.grid.modules.emit('scene:broadcast-changed', state),
            prepareFrame: (camera, renderer) => {
                this.flatlandPresentationManager?.restoreAll?.();
                // Background presentation follows this output's projection,
                // without assigning it as the user's active camera.
                syncSceneBackgroundPresentation({ ...this, renderCamera: camera });
                this.grid.modules.emit?.('scene:before-render', {
                    scene: this.scene, renderer, camera, deltaTime: 0,
                    broadcast: true
                });
            },
            restoreFrame: () => {
                syncSceneBackgroundPresentation(this);
                this.flatlandPresentationManager?.applyAll?.();
            }
        });

        // Environment state deliberately starts from the legacy defaults on
        // every scene load. Space component runtimes reapply their authored
        // state after a scene reload instead of the scene carrying external
        // ownership through its own hot-reload state.
        this._lightingOwner = null;
        this._backgroundOwner = null;
        this._atmosphere = null;
        this._backgroundTexture = null;
        this._backgroundLive = false;
        this._backgroundColor = splitSerializedColor(
            DEFAULT_SCENE_BACKGROUND_COLOR,
            DEFAULT_SCENE_BACKGROUND_COLOR
        );
        this._gridOwner = null;
        this._gridFloorBounds = normalizeGridFloor();
        this.walkColliders = ctx?.previousState?.walkColliders instanceof Map
            ? new Map(ctx.previousState.walkColliders)
            : new Map();
        this._walkColliderRegistryToken = {};
        this._walkPhysicsOwnerToken = Symbol('core.scene:walk-query-proxies');
        this._walkPhysicsControllerOwnerToken = Symbol('core.scene:walk-controller');
        this._walkPhysicsControllerId = 'core.scene:walk-controller';
        this._walkPhysicsApi = null;
        this._walkPhysicsRegistryToken = null;
        this._walkPhysicsControllerApi = null;
        this._walkPhysicsColliderIds = new Map();
        this._walkPhysicsRegisteredProxyIds = new Set();
        this._walkPhysicsColliderSequence = 0;
        grid.modules.on('module:before-unload', ({ id } = {}) => {
            if (id === 'core.physics') this._destroyWalkPhysicsBridge?.();
        });
        grid.modules.on('module:loaded', ({ id } = {}) => {
            if (id !== 'core.physics') return;
            if (!this.walkMode) {
                if (this.walkColliders.size) this._ensureWalkPhysicsBridge();
                return;
            }
            const position = this._getMovementPosition?.() || this.camera?.position;
            if (position) this._ensureWalkPhysicsController?.(position);
        });
        this.scene.background = new THREE.Color(DEFAULT_SCENE_BACKGROUND_COLOR);
        this.renderer.setClearColor(DEFAULT_SCENE_BACKGROUND_COLOR, 1);
        this.liveEquirectangularBackground = createLiveEquirectangularBackground();
        this.scene.add(this.liveEquirectangularBackground);
        this.flatlandBackgroundSurface = createFlatlandBackgroundSurface();
        this.scene.add(this.flatlandBackgroundSurface);

        // Lighting: hemisphere fill (sky/ground tint) plus a directional sun
        // light so lit materials (MeshStandard/Phong on entities and imported
        // models) have shape instead of rendering black.
        const defaultLighting = normalizeSceneLighting();
        this.hemisphereLight = new THREE.HemisphereLight(
            defaultLighting.hemisphereSkyColor,
            defaultLighting.hemisphereGroundColor,
            defaultLighting.hemisphereIntensity
        );
        this.scene.add(this.hemisphereLight);

        this.directionalLight = new THREE.DirectionalLight(
            defaultLighting.directionalColor,
            defaultLighting.directionalIntensity
        );
        this.directionalLight.position.set(
            defaultLighting.directionalPosition.x,
            defaultLighting.directionalPosition.y,
            defaultLighting.directionalPosition.z
        );
        this.directionalLight.castShadow = DEFAULT_SCENE_ENVIRONMENT.keyCastShadow;
        this.directionalLight.shadow.mapSize.set(
            KEY_LIGHT_SHADOW.mapSize,
            KEY_LIGHT_SHADOW.mapSize
        );
        this.directionalLight.shadow.bias = KEY_LIGHT_SHADOW.bias;
        this.directionalLight.shadow.normalBias = KEY_LIGHT_SHADOW.normalBias;
        fitKeyLightShadowCamera(this.directionalLight);
        this.scene.add(this.directionalLight);
        this.moonLight = new THREE.DirectionalLight('#c6d7ff',0);
        this.moonLight.shadow.mapSize.set(KEY_LIGHT_SHADOW.mapSize,KEY_LIGHT_SHADOW.mapSize);
        this.moonLight.shadow.bias=KEY_LIGHT_SHADOW.bias;
        this.moonLight.shadow.normalBias=KEY_LIGHT_SHADOW.normalBias;
        fitKeyLightShadowCamera(this.moonLight);
        this.scene.add(this.moonLight);

        // The legacy 100x100 grid remains the no-component default. Floor
        // resources are scene-owned and untagged so they never participate in
        // object selection; space components only borrow them through the
        // token-guarded API below.
        this.gridHelper = new THREE.LineSegments(
            createSceneGridGeometry(DEFAULT_SCENE_GRID),
            createSceneGridLineMaterial()
        );
        this.gridHelper.name = 'grid-scene-grid';
        this.gridHelper.renderOrder = 0;
        this.gridHelper.raycast = () => {};
        this._gridLineGeometryKey = `${DEFAULT_SCENE_GRID.size}:${DEFAULT_SCENE_GRID.tileCount}:${DEFAULT_SCENE_GRID.circular}`;
        this.scene.add(this.gridHelper);

        // All three layers are intentionally coplanar: unoffset grid lines are
        // closest, the texture uses polygon offset 1, and the solid underlay
        // uses offset 2. This remains stable when depth precision is low at
        // shallow or distant camera angles.
        this.gridFloorGeometry = createGridFloorGeometry(DEFAULT_SCENE_GRID);
        this._gridFloorGeometryKey = `${DEFAULT_SCENE_GRID.size}:false`;
        const gridFloorMaterials = createSceneGridFloorMaterials();
        this.gridFloorBackground = new THREE.Mesh(
            this.gridFloorGeometry,
            gridFloorMaterials.background
        );
        this.gridFloorBackground.name = 'grid-scene-floor-background';
        this.gridFloorBackground.rotation.x = -Math.PI / 2;
        this.gridFloorBackground.position.y = 0;
        this.gridFloorBackground.renderOrder = -2;
        this.gridFloorBackground.visible = false;
        this.gridFloorBackground.raycast = () => {};
        this.scene.add(this.gridFloorBackground);

        this.gridFloorTexture = new THREE.Mesh(
            this.gridFloorGeometry,
            gridFloorMaterials.texture
        );
        this.gridFloorTexture.name = 'grid-scene-floor-texture';
        this.gridFloorTexture.rotation.x = -Math.PI / 2;
        this.gridFloorTexture.position.y = 0;
        this.gridFloorTexture.renderOrder = -1;
        this.gridFloorTexture.visible = false;
        this.gridFloorTexture.raycast = () => {};
        this.scene.add(this.gridFloorTexture);

        // Shadow catcher: the grid floor is unlit MeshBasicMaterial and can't
        // receive shadows, so a ShadowMaterial on the same footprint renders
        // them. It only draws where a shadow-casting light darkens it, so an
        // empty scene stays untouched.
        this.shadowCatcher = new THREE.Mesh(
            this.gridFloorGeometry,
            new THREE.ShadowMaterial({
                opacity: SHADOW_CATCHER_OPACITY,
                depthWrite: false
            })
        );
        this.shadowCatcher.name = 'grid-scene-shadow-catcher';
        this.shadowCatcher.rotation.x = -Math.PI / 2;
        this.shadowCatcher.position.y = SHADOW_CATCHER_HEIGHT;
        this.shadowCatcher.receiveShadow = true;
        this._shadowCatcherEnabled = DEFAULT_SCENE_ENVIRONMENT.shadowCatcher;
        this.shadowCatcher.visible = this._shadowCatcherEnabled;
        this.shadowCatcher.raycast = () => {};
        this.scene.add(this.shadowCatcher);

        // Camera default — unless this is a hot reload, in which case the
        // player picks back up exactly where they were.
        const previousState = ctx?.previousState || null;
        this._flightRoll = previousState?.flightRoll || 0;
        this._rollReset = previousState?.rollReset || null;
        this._rollChord = false;
        const prevCamera = previousState?.camera;
        if (prevCamera) {
            this.camera.position.copy(prevCamera.position);
            this.camera.quaternion.copy(prevCamera.quaternion);
            this.camera.fov = normalizeCameraFov(prevCamera.fov);
            this.camera.updateProjectionMatrix();
        } else {
            this.camera.position.set(0, 5, 10);
            this.camera.lookAt(0, 0, 0);
        }

        // Third person owns a stable player/avatar anchor and derives the
        // rendered camera from its position and rotation offsets. This keeps
        // the avatar at the user's actual location while the camera orbits or
        // zooms independently around it.
        const persistedCameraMode = initialUserSettings?.cameraMode === 'third'
            ? 'third'
            : 'first';
        this.cameraMode = previousState?.cameraMode || persistedCameraMode;
        const thirdPersonPositionSource = previousState?.thirdPersonPositionOffset
            || initialUserSettings?.thirdPersonPositionOffset;
        const normalizedThirdPersonPosition = normalizeThirdPersonPositionOffset(
            thirdPersonPositionSource
        );
        const avatarProfile = grid.modules.get('core.users')?.api?.getCurrentUser?.()
            || grid.profileManager?.getSession?.()?.profile;
        this.avatarCameraKey = avatarCameraHeightKey(avatarProfile?.avatarModel);
        this.avatarCameraScale = normalizeAvatarModel(avatarProfile?.avatarModel).scale;
        this.avatarOrbitOrigins = normalizeAvatarOrbitOrigins(
            previousState?.avatarOrbitOrigins || initialUserSettings?.avatarOrbitOrigins);
        this.avatarCameraHeightOffsets = normalizeAvatarCameraHeightOffsets(
            previousState?.avatarCameraHeightOffsets || initialUserSettings?.avatarCameraHeightOffsets);
        this.thirdPersonPositionOffset = this.avatarCameraKey === 'disc'
            ? normalizeProfileThirdPersonPositionOffset(thirdPersonPositionSource)
            : normalizedThirdPersonPosition;
        if (Object.hasOwn(this.avatarCameraHeightOffsets, this.avatarCameraKey)) {
            this.thirdPersonPositionOffset.y = this.avatarCameraHeightOffsets[this.avatarCameraKey];
        } else if (Object.keys(this.avatarCameraHeightOffsets).length) {
            this.thirdPersonPositionOffset.y = 0;
        }
        this.avatarCameraHeightOffsets[this.avatarCameraKey] = this.thirdPersonPositionOffset.y;
        if (!prevCamera && this.cameraMode === 'first') {
            this.camera.position.y += getFirstPersonCameraHeight(false, this) - AVATAR_DISC_CENTER_HEIGHT;
        }
        if (normalizedThirdPersonPosition.y !== this.thirdPersonPositionOffset.y) {
            try {
                await storageApi?.setUserSetting?.(
                    'thirdPersonPositionOffset',
                    { ...this.thirdPersonPositionOffset }
                );
            } catch { /* retry the legacy offset migration on the next load */ }
        }
        this.thirdPersonRotationOffset = normalizeThirdPersonRotationOffset(
            previousState?.thirdPersonRotationOffset
                || initialUserSettings?.thirdPersonRotationOffset
        );
        const walkStateSource = typeof previousState?.walkMode === 'boolean'
            ? previousState
            : {
                ...previousState,
                walkMode: initialUserSettings?.walkMode === true
            };
        this.crouchToggle = initialUserSettings?.crouchToggle === true;
        this.crouching = previousState?.crouching === true;
        this.crouchAmount = THREE.MathUtils.clamp(Number(previousState?.crouchAmount) || 0, 0, 1);
        this._crouchLatched = this.crouchToggle && previousState?.crouchLatched === true;
        const firstPersonExtraHeight = this.cameraMode === 'first'
            ? getFirstPersonCameraHeight(true, this) - AVATAR_DISC_CENTER_HEIGHT : 0;
        const restoredWalk = resolveWalkRuntimeState(
            walkStateSource, this.camera.position.y - firstPersonExtraHeight,
            { restoring: !!prevCamera }
        );
        const { hasPreviousWalkMode } = restoredWalk;
        this.walkMode = restoredWalk.walkMode;
        this.walkVerticalVelocity = restoredWalk.walkVerticalVelocity;
        this.walkGrounded = restoredWalk.walkGrounded;
        this._preferredWalkMode = typeof previousState?.preferredWalkMode === 'boolean'
            ? previousState.preferredWalkMode
            : this.walkMode;
        this._lastWalkUpTapAt = null;
        this._lastWalkUpTapCode = null;
        this._walkSettingTouched = hasPreviousWalkMode;
        this._restoringWalkPreference = false;
        this._walkDestroyed = false;

        if (prevCamera?.fov == null) {
            this.camera.fov = normalizeCameraFov(initialUserSettings?.cameraFov);
            this.camera.updateProjectionMatrix();
        }

        // Bind API methods
        for (const key in this.api) {
            if (typeof this.api[key] === 'function') {
                this.api[key] = this.api[key].bind(this);
            }
        }

        // Movement state (units/second; velocity is smoothed toward the
        // input direction for fluid starts/stops)
        this.moveSpeed = 6;
        this.sprintMultiplier = 2.5;
        this.rotateSpeed = 1.5; // rad/s
        this.lookSpeed = 0.005; // rad/px — full turn in ~1250px of mouse travel at 1x
        this.lookSensitivity = normalizeLookSensitivity(initialUserSettings?.[LOOK_SENSITIVITY_SETTING]);
        this.invertLookY = initialUserSettings?.[INVERT_LOOK_Y_SETTING] === true;
        this.velocity = new THREE.Vector3();
        this.walkInputVelocity = null;
        this.camera.position.y = restoredWalk.cameraY + firstPersonExtraHeight;
        this.thirdPersonPlayerPosition = null;
        this.thirdPersonPlayerQuaternion = null;
        this._thirdPersonSyncedCameraPosition = null;
        this._thirdPersonSyncedCameraQuaternion = null;
        this._cameraModeTransition = null;
        this._thirdPersonOffsetPersistTimer = null;
        this._thirdPersonVerticalWheelUntil = 0;
        this._thirdPersonOffsetEuler = new THREE.Euler(0, 0, 0, 'YXZ');
        this._thirdPersonOffsetQuaternionValue = new THREE.Quaternion();
        this._thirdPersonCameraOffset = new THREE.Vector3();
        this._thirdPersonFirstPersonOffset = new THREE.Vector3();
        this.thirdPersonCameraCollision = initialUserSettings?.thirdPersonCameraCollision !== false;
        this._cameraCastDirection = new THREE.Vector3();
        this._cameraCastStart = new THREE.Vector3();
        this._thirdPersonOrbitTarget = new THREE.Vector3();
        this._thirdPersonCameraPosition = new THREE.Vector3();
        this._thirdPersonLookAtMatrix = new THREE.Matrix4();
        this._thirdPersonCenteredQuaternion = new THREE.Quaternion();
        this._thirdPersonInputQuaternion = new THREE.Quaternion();
        this._thirdPersonViewDirection = new THREE.Vector3();
        this._thirdPersonWorldUp = new THREE.Vector3(0, 1, 0);
        this._thirdPersonLocalX = new THREE.Vector3(1, 0, 0);
        this._firstPersonOrientation = new THREE.Euler(0, 0, 0, 'YXZ');
        this._thirdPersonHandoffQuaternion = previousState?.thirdPersonHandoffQuaternion
            ? new THREE.Quaternion().copy(previousState.thirdPersonHandoffQuaternion)
            : null;

        if (this.cameraMode === 'third') {
            const retainedPosition = previousState?.thirdPersonPlayerPosition;
            const retainedQuaternion = previousState?.thirdPersonPlayerQuaternion;
            if (retainedPosition && retainedQuaternion) {
                this.thirdPersonPlayerPosition = new THREE.Vector3().copy(retainedPosition);
                this.thirdPersonPlayerQuaternion = new THREE.Quaternion().copy(retainedQuaternion);
                this._syncThirdPersonCamera();
            } else {
                // Cold boot and upgrades from the former "avatar ahead of the
                // camera" implementation derive the avatar body root from the
                // current first-person height, then apply the camera offset.
                this.cameraMode = 'first';
                this._enterThirdPerson();
            }
        }

        // Flatland is a local view axis, not a third value in cameraMode. The
        // spatial rig stays intact underneath it so leaving can restore the
        // exact first/third-person choice and orientation at the moved anchor.
        const requestedViewMode = previousState?.viewMode
            || initialUserSettings?.viewMode;
        this.viewMode = requestedViewMode === 'flatland' ? 'flatland' : 'spatial';
        this.flatlandViewHeight = normalizeFlatlandViewHeight(
            previousState?.flatlandViewHeight
                ?? initialUserSettings?.flatlandViewHeight
        );
        const retainedFlatlandPosition = previousState?.flatlandPlayerPosition;
        const spatialPosition = this.cameraMode === 'third' && this.thirdPersonPlayerPosition
            ? this.thirdPersonPlayerPosition
            : this.camera.position.clone().add(
                new THREE.Vector3(0, -getFirstPersonCameraHeight(this.walkMode, this), 0)
            );
        this.flatlandPlayerPosition = retainedFlatlandPosition
            ? new THREE.Vector3().copy(retainedFlatlandPosition)
            : new THREE.Vector3().copy(spatialPosition);
        const spatialQuaternion = this.cameraMode === 'third'
            ? this.thirdPersonPlayerQuaternion
            : this.camera.quaternion;
        const spatialYaw = spatialQuaternion
            ? new THREE.Euler().setFromQuaternion(spatialQuaternion, 'YXZ').y
            : 0;
        // The third-person quaternion owns camera orbit, not body facing.
        // Directional movement faces travel; MMO movement retains body facing
        // for strafing. Right camera drags turn it when avatar turning is on.
        // Other stationary orbit changes retain the body's facing.
        this.spatialPlayerYaw = Number.isFinite(previousState?.spatialPlayerYaw)
            ? previousState.spatialPlayerYaw : spatialYaw;
        this.flatlandPlayerYaw = Number.isFinite(previousState?.flatlandPlayerYaw)
            ? previousState.flatlandPlayerYaw
            : spatialYaw;
        this._flatlandViewPersistTimer = null;
        this._flatlandForward = new THREE.Vector3(0, 0, -1);
        this._flatlandRight = new THREE.Vector3(1, 0, 0);
        const turn = previousState?.flatlandIsometricTurn ?? grid.storage?.get?.('flatlandIsometricTurn');
        this.flatlandIsometricTurn = [0, 1, 2, 3].includes(turn) ? turn : 0;
        const modelView = previousState?.flatlandModelView ?? grid.storage?.get?.('flatlandModelView');
        this.flatlandModelView = FLATLAND_MODEL_VIEWS.includes(modelView) ? modelView : DEFAULT_FLATLAND_MODEL_VIEW;
        this.flatlandPresentationManager = new FlatlandPresentationManager({
            getModelView: () => this.flatlandModelView,
            getIsometricTurn: () => this.flatlandIsometricTurn,
            getEntities: () => this.grid.modules.get('core.entities')?.api?.getAll?.() || [],
            getPolicy: (entity) => this.grid.modules.get('core.entities')?.api
                ?.getFlatlandPresentationPolicy?.(entity),
            getCamera: () => this.flatlandCamera,
            isActive: () => isFlatlandObjectPresentationActive(this)
        });
        if (this.viewMode === 'flatland') {
            this._groundFlatlandPlayer();
            this._syncFlatlandCamera();
            this._setNavigationCamera(this.flatlandCamera, 'flatland-restored');
        }

        // Walk/jump uses the rebindable vertical-up action owned by core.input.
        // The foreign listener is explicitly removed/rebound across dependency
        // reloads so scene HMR never stacks gesture handlers.
        this._walkUpHandler = (event) => this._onWalkUpAction(event);
        this._walkDownHandler = event => this._onWalkDownAction(event);
        this._walkSuppressedHandler = ({ action }) => {
            if (action === 'up') this._resetWalkTapGesture();
        };
        this._walkInputApi = null;
        this._avatarProfileUpdatedHandler = profile => this._restoreAvatarCameraHeight(profile);
        this._avatarCameraUsersApi = null;
        this._bindAvatarCameraProfile();
        grid.modules.on('module:before-unload', ({ id } = {}) => {
            if (id === 'core.users') this._unbindAvatarCameraProfile();
        });
        grid.modules.on('module:loaded', ({ id } = {}) => {
            if (id === 'core.users') this._bindAvatarCameraProfile();
        });
        this._bindWalkInput();
        grid.modules.on('module:before-unload', ({ id }) => {
            if (id === 'core.input') { this._crouchLatched = false; this._unbindWalkInput(); }
        });
        grid.modules.on('module:loaded', ({ id }) => {
            if (id === 'core.input') this._bindWalkInput();
        });

        // Raycaster for click detection
        this.raycaster = new THREE.Raycaster();
        this.mouse = new THREE.Vector2();

        // Hover tracking: raycast on frames where the pointer moved and
        // emit entity:hoverstart / entity:hoverend (used by name tags to
        // expand truncated names, etc.).
        this.hoveredEntityId = null;
        this._hoverDirty = false;
        this._hoverX = 0;
        this._hoverY = 0;
        this._hoverOnCanvas = false;

        // Resize handler (tracked: removed automatically on unload)
        ctx.addDOMListener(window, 'resize', this.onWindowResize.bind(this));

        // Right-click menus open on button release, and only when the mouse
        // didn't drag in between (right-drag is camera look).
        this.rightDown = null; // { travel, moved }
        this.leftCameraDown = null;
        this.leftCameraDelta = { x: 0, y: 0 };
        // Flatland canvas pan: screen pixels gathered from the camera-drag
        // gestures and the middle button, spent once per frame.
        this.flatlandPanDelta = { x: 0, y: 0 };
        this.middlePanDown = false;
        this._leftCameraClick = false;
        this._suppressLeftCameraClick = false;
        ctx.addDOMListener(window, 'blur', () => {
            this._cancelLeftCameraDrag();
            this.rightDown = null;
            this._endFlatlandPan?.();
        });

        // Free look: double-click on empty space locks the pointer and the
        // mouse steers the camera until the lock ends (Esc / dblclick).
        // Toggleable in Cyberdeck → Settings → General → Controls
        // (doubleClickMouseLook).
        this.freeLookActive = false;
        this._freeLookRequested = false;
        this.freeLookDelta = { x: 0, y: 0 };
        this.doubleClickMouseLook = initialUserSettings?.doubleClickMouseLook !== false;
        this.directionalMovement = initialUserSettings?.directionalMovement !== false;
        this.cameraDirectedFlight = initialUserSettings?.cameraDirectedFlight === true;
        this.disableRightDragVrmTurning = initialUserSettings?.disableRightDragVrmTurning !== false;
        this.disableRightDragDiscTurning = initialUserSettings?.disableRightDragDiscTurning === true;
        this.showTargetingReticle = initialUserSettings?.showTargetingReticle !== false;
        this.showThirdPersonTargetingReticle =
            initialUserSettings?.showThirdPersonTargetingReticle !== false;
        grid.modules.on('settings:changed', ({ key, value }) => {
            if (key === LOOK_SENSITIVITY_SETTING) this.lookSensitivity = normalizeLookSensitivity(value);
            if (key === INVERT_LOOK_Y_SETTING) this.invertLookY = value === true;
            if (key === 'doubleClickMouseLook') this.doubleClickMouseLook = value !== false;
            if (key === 'crouchToggle') { this.crouchToggle = value === true; this._crouchLatched = false; }
            if (key === 'directionalMovement') this.directionalMovement = value !== false;
            if (key === 'thirdPersonCameraCollision') this.thirdPersonCameraCollision = value !== false;
            if (key === 'cameraDirectedFlight') this.cameraDirectedFlight = value === true;
            if (key === 'disableRightDragVrmTurning') this.disableRightDragVrmTurning = value !== false;
            if (key === 'disableRightDragDiscTurning') this.disableRightDragDiscTurning = value === true;
            if (key === 'showTargetingReticle') {
                this.showTargetingReticle = value !== false;
                this._updateTargetingReticleVisibility();
            }
            if (key === 'showThirdPersonTargetingReticle') {
                this.showThirdPersonTargetingReticle = value !== false;
                this._updateTargetingReticleVisibility();
            }
            if (key === 'walkMode') this.api.setWalkMode(value === true, { persist: false });
            if (key === 'cameraFov') this.api.setCameraFov(value, { persist: false });
            if (key === 'cameraMode') this.api.setCameraMode(value, { persist: false });
            if (key === 'viewMode') this.api.setViewMode(value, { persist: false });
            if (key === 'flatlandViewHeight') {
                this.api.setFlatlandViewHeight(value, { persist: false });
            }
            if (key === 'thirdPersonPositionOffset') {
                this.api.setThirdPersonPositionOffset(value, { persist: false });
            }
            if (key === 'thirdPersonRotationOffset') {
                this.api.setThirdPersonRotationOffset(value, { persist: false });
            }
            if (key === RENDER_QUALITY_SETTING) {
                this.api.setRenderQuality(value, { persist: false });
            }
            if (key === SHADOW_QUALITY_SETTING) {
                this.api.setShadowQuality(value, { persist: false });
            }
            if (key === 'allowSpaceCameraEffects') {
                this.postProcessManager?.setEnabled?.(value !== false);
                this.grid.modules.emit('camera:effects-enabled-changed', {
                    enabled: value !== false
                });
            }
            if (key === 'allowAuthoredCameras') {
                const enabled = this.api.setAuthoredCameraConsent(value === true, {
                    persist: false
                });
                this.grid.modules.emit('camera:authored-enabled-changed', { enabled });
            }
            if (key === 'allowCustomShaders') {
                this.postProcessManager?.setAllowCustomShaders?.(value === true);
                this.grid.modules.emit('camera:custom-shaders-enabled-changed', {
                    enabled: value === true
                });
            }
        });
        grid.modules.on('webxr:session-started', () => {
            this._renderQualityPending = true;
        });
        grid.modules.on('webxr:session-ended', () => {
            this._applyRenderQuality('webxr-ended');
        });
        ctx.addDOMListener(document, 'pointerlockchange', () => {
            const locked = document.pointerLockElement === this.renderer.domElement;
            this.freeLookActive = locked && this._freeLookRequested;
            if (locked && this.leftCameraDown) this.leftCameraDown.locked = true;
            if (!locked && this.leftCameraDown?.locked) this._cancelLeftCameraDrag();
            if (!locked) this._freeLookRequested = false;
            this._updateTargetingReticleVisibility();
        });

        // Center target cursor shown while free look is engaged; aiming
        // (e.g. double-clicks) goes through it.
        this.crosshair = document.createElement('div');
        this.crosshair.style.cssText =
            'position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);width:14px;height:14px;' +
            'border:2px solid rgba(255,255,255,0.9);border-radius:50%;box-shadow:0 0 3px rgba(0,0,0,0.8);' +
            'pointer-events:none;z-index:50;display:none;';
        const crosshairDot = document.createElement('div');
        crosshairDot.style.cssText =
            'position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);' +
            'width:2px;height:2px;background:rgba(255,255,255,0.9);border-radius:50%;';
        this.crosshair.appendChild(crosshairDot);
        document.body.appendChild(this.crosshair);

        // Click handler for entity interactions
        ctx.addDOMListener(this.renderer.domElement, 'pointerdown', (event) => {
            if (event.target === this.renderer.domElement) {
                this.grid.modules.get('core.ui')?.api?.beginPointerTool?.(event);
            }
        });
        this.renderer.domElement.addEventListener('mousedown', this.onCanvasMouseDown.bind(this));
        this.renderer.domElement.addEventListener('click', this.onCanvasClick.bind(this));
        this.renderer.domElement.addEventListener('dblclick', this.onCanvasDoubleClick.bind(this));
        this.renderer.domElement.addEventListener('contextmenu', (e) => e.preventDefault());
        ctx.addDOMListener(
            this.renderer.domElement,
            'wheel',
            this.onCanvasWheel.bind(this),
            { passive: false }
        );
        ctx.addDOMListener(window, 'mousemove', this.onWindowMouseMove.bind(this));
        ctx.addDOMListener(this.renderer.domElement, 'mouseleave', () => {
            this._hoverOnCanvas = false;
            this._hoverDirty = true;
        });
        ctx.addDOMListener(window, 'mouseup', this.onWindowMouseUp.bind(this), true);
        this._bindBrowserCameraDrag(ctx);
    },

    onDisable() {
        this.broadcastRenderer?.stop?.();
        this._cancelBrowserCameraDrag();
        globalThis.window?.gridDesktop?.browserPanel?.setCameraDragEnabled?.(false);
        this._browserCameraDragEnabled = false;
    },

    onUnload(grid, { reloading } = {}) {
        this._pendingColorSample = null;
        this._disposeBrowserCameraDrag?.();
        const retainedBroadcast = reloading
            ? this.broadcastRenderer?.getRetainedState?.() || null : null;
        this.broadcastRenderer?.destroy?.();
        this.broadcastRenderer = null;
        this._cancelLeftCameraDrag();
        this._unbindAvatarCameraProfile?.();
        this._gaussianSplatRendererGeneration =
            (this._gaussianSplatRendererGeneration || 0) + 1;
        this._gaussianSplatRendererPromise = null;
        const retainedWalkColliders = reloading && this.walkColliders instanceof Map
            ? new Map(this.walkColliders)
            : null;
        const retainedRenderQuality = reloading
            ? this.renderQualityManager?.getRetainedState?.() || null
            : null;
        this._walkDestroyed = true;
        this._destroyWalkPhysicsBridge?.();
        this._unbindWalkInput?.();
        this._walkUpHandler = null;
        this._walkSuppressedHandler = null;
        this._resetWalkTapGesture?.();
        this.flatlandPresentationManager?.destroy?.();
        this.flatlandPresentationManager = null;
        if (this._flatlandViewPersistTimer) {
            const ctx = this.grid?.ctx;
            if (ctx?.clearTimer) ctx.clearTimer(this._flatlandViewPersistTimer);
            else clearTimeout(this._flatlandViewPersistTimer);
            this._flatlandViewPersistTimer = null;
        }

        // Flush hover state so entities (name tags) don't stay stuck in
        // their hovered look — no more hover events will ever fire from
        // this instance.
        if (this.hoveredEntityId) {
            grid.modules.emit('entity:hoverend', { entityId: this.hoveredEntityId });
            this.hoveredEntityId = null;
        }

        // Canvas listeners die with the canvas; the window/document ones
        // were context-tracked and are removed by the manager.
        this.renderer?.domElement?.remove();
        this.crosshair?.remove();
        this.crosshair = null;
        this.infiniteGridLines?.removeFromParent();
        this.infiniteGridLines?.material.dispose();
        this.infiniteGridLines = null;
        this.gridHelper?.removeFromParent?.();
        this.gridHelper?.geometry?.dispose?.();
        const gridMaterials = Array.isArray(this.gridHelper?.material)
            ? this.gridHelper.material
            : [this.gridHelper?.material];
        for (const material of gridMaterials) material?.dispose?.();
        this.gridFloorBackground?.removeFromParent?.();
        this.gridFloorTexture?.removeFromParent?.();
        this.liveEquirectangularBackground?.removeFromParent?.();
        this.flatlandBackgroundSurface?.removeFromParent?.();
        if (this.liveEquirectangularBackground?.material?.uniforms?.tEquirect) {
            // The active space runtime owns this borrowed texture.
            this.liveEquirectangularBackground.material.uniforms.tEquirect.value = null;
            this.liveEquirectangularBackground.material.uniforms.decodeVideoTexture.value = false;
        }
        this.liveEquirectangularBackground?.geometry?.dispose?.();
        this.liveEquirectangularBackground?.material?.dispose?.();
        if (this.flatlandBackgroundSurface?.material) {
            // The active space runtime owns this borrowed texture.
            this.flatlandBackgroundSurface.material.map = null;
            this.flatlandBackgroundSurface.material.dispose?.();
        }
        this.flatlandBackgroundSurface?.geometry?.dispose?.();
        this.gridFloorGeometry?.dispose?.();
        this.gridFloorBackground?.material?.dispose?.();
        if (this.gridFloorTexture?.material) {
            // The active space runtime owns and disposes its borrowed texture.
            this.gridFloorTexture.material.map = null;
            this.gridFloorTexture.material.dispose?.();
        }
        this.gridHelper = null;
        this.gridFloorGeometry = null;
        this.gridFloorBackground = null;
        this.gridFloorTexture = null;
        this.liveEquirectangularBackground = null;
        this.flatlandBackgroundSurface = null;
        this.shadowCatcher?.removeFromParent?.();
        this.shadowCatcher?.material?.dispose?.();
        this.shadowCatcher = null;
        this.directionalLight?.shadow?.map?.dispose?.();
        this.postProcessManager?.destroy?.();
        this.postProcessManager = null;
        this.cameraDirector?.destroy?.();
        this.cameraDirector = null;
        this.renderCamera = null;
        this.navigationCamera = null;
        this.flatlandCamera = null;
        this.renderFeatureManager?.destroy?.();
        this.renderFeatureManager = null;
        this.shaderAssetManager?.destroy?.();
        this.shaderAssetManager = null;
        this.postProcessStack?.destroy?.();
        this.postProcessStack = null;
        this.postProcessAssetManager?.destroy?.();
        this.postProcessAssetManager = null;
        this._postProcessStackHandles = [];
        this._postProcessStackOwner = null;
        this._cameraEffectState = null;
        this._postProcessCompositeOwner = null;
        this.renderQualityManager = null;
        this._lastRenderMetrics = null;
        this._appliedRenderPixelRatio = null;
        this._appliedShadowQuality = null;
        this._renderQualityPending = false;
        this.gaussianSplatRenderer?.removeFromParent?.();
        this.gaussianSplatRenderer?.dispose?.();
        this.gaussianSplatRenderer = null;
        this.renderer?.dispose();
        // Give the GPU context back — browsers only allow a handful.
        this.renderer?.forceContextLoss?.();
        this.renderer = null;
        this.hemisphereLight = null;
        this.directionalLight = null;
        this.moonLight?.removeFromParent();
        this.moonLight?.shadow?.dispose?.();
        this.moonLight?.dispose?.();
        this.moonLight = null;
        this._lightingOwner = null;
        this._backgroundOwner = null;
        this._atmosphere = null;
        this._backgroundTexture = null;
        this._backgroundLive = false;
        this._backgroundColor = null;
        this._gridOwner = null;
        this.walkColliders?.clear?.();
        this.walkColliders = null;
        this._walkColliderRegistryToken = null;

        // Live entity meshes are re-parented into the fresh scene by
        // core.entities when it sees this module load again.
        if (reloading) {
            return {
                camera: {
                    position: this.camera.position.clone(),
                    quaternion: this.camera.quaternion.clone(),
                    fov: this.camera.fov,
                },
                flightRoll: this._flightRoll,
                rollReset: this._rollReset,
                cameraMode: this.cameraMode,
                viewMode: this.viewMode,
                flatlandViewHeight: this.flatlandViewHeight,
                flatlandModelView: this.flatlandModelView,
                flatlandIsometricTurn: this.flatlandIsometricTurn,
                flatlandPlayerPosition: this.flatlandPlayerPosition?.clone?.() || null,
                flatlandPlayerYaw: this.flatlandPlayerYaw,
                spatialPlayerYaw: this.spatialPlayerYaw,
                avatarCameraKey: this.avatarCameraKey,
                avatarOrbitOrigins: { ...this.avatarOrbitOrigins },
                avatarCameraHeightOffsets: { ...this.avatarCameraHeightOffsets,
                    [this.avatarCameraKey || 'disc']: this.thirdPersonPositionOffset.y },
                thirdPersonPositionOffset: { ...this.thirdPersonPositionOffset },
                thirdPersonRotationOffset: { ...this.thirdPersonRotationOffset },
                thirdPersonPlayerPosition: this.thirdPersonPlayerPosition?.clone?.() || null,
                thirdPersonPlayerQuaternion: this.thirdPersonPlayerQuaternion?.clone?.() || null,
                thirdPersonHandoffQuaternion:
                    this._thirdPersonHandoffQuaternion?.clone?.() || null,
                crouching: this.crouching === true,
                crouchAmount: this.crouchAmount || 0,
                crouchLatched: this._crouchLatched === true,
                walkMode: this.walkMode === true,
                walkGrounded: this.walkGrounded === true,
                preferredWalkMode: this._preferredWalkMode === true,
                walkVerticalVelocity: Number.isFinite(this.walkVerticalVelocity)
                    ? this.walkVerticalVelocity
                    : 0,
                walkColliders: retainedWalkColliders,
                renderQuality: retainedRenderQuality,
                broadcast: retainedBroadcast
            };
        }
    },

    _markShadowMaterialsForUpdate() {
        this.scene?.traverse?.((object) => {
            const materials = Array.isArray(object?.material)
                ? object.material
                : [object?.material];
            for (const material of materials) {
                if (material) material.needsUpdate = true;
            }
        });
    },

    _applyRenderQuality(reason = 'update', { resize = false } = {}) {
        const manager = this.renderQualityManager;
        const renderer = this.renderer;
        if (!manager || !renderer) return null;
        const status = manager.getStatus();

        // WebXR owns the framebuffer dimensions while presenting. Remember
        // local setting/adaptive changes and apply them after Three releases
        // the session rather than resizing the headset target underneath it.
        if (renderer.xr?.isPresenting === true) {
            this._renderQualityPending = true;
            return {
                ...status,
                pending: true,
                appliedPixelRatio: this._appliedRenderPixelRatio
            };
        }

        const wasPending = this._renderQualityPending;
        const pixelRatioChanged = this._appliedRenderPixelRatio !== status.pixelRatio;
        if (resize || pixelRatioChanged || wasPending) {
            renderer.setPixelRatio?.(status.pixelRatio);
            renderer.setSize?.(window.innerWidth, window.innerHeight);
            this.postProcessManager?.setSize?.(
                window.innerWidth,
                window.innerHeight,
                status.pixelRatio
            );
            this._appliedRenderPixelRatio = status.pixelRatio;
        }

        const shadowMapTypes = {
            high: THREE.PCFSoftShadowMap,
            medium: THREE.PCFShadowMap,
            low: THREE.BasicShadowMap,
            off: THREE.BasicShadowMap
        };
        const shadowChanged = this._appliedShadowQuality !== status.effectiveShadowQuality;
        if (shadowChanged && renderer.shadowMap) {
            renderer.shadowMap.enabled = status.shadowsEnabled;
            renderer.shadowMap.type = shadowMapTypes[status.effectiveShadowQuality]
                ?? THREE.PCFShadowMap;
            renderer.shadowMap.needsUpdate = true;
            this._markShadowMaterialsForUpdate();
            this._appliedShadowQuality = status.effectiveShadowQuality;
        }

        this._renderQualityPending = false;
        this.grid?.modules?.emit?.('render:quality-changed', {
            ...status,
            reason
        });
        return {
            ...status,
            pending: false,
            appliedPixelRatio: this._appliedRenderPixelRatio
        };
    },

    _syncPostProcessPipeline() {
        const manager = this.postProcessManager;
        const ownerToken = this._postProcessCompositeOwner;
        if (!manager || ownerToken === null || ownerToken === undefined) return false;
        const passes = [];
        const cameraEffect = this._cameraEffectState;
        if (cameraEffect?.config?.active) {
            passes.push({
                id: 'space-camera-effects',
                order: -100000,
                preset: cameraEffect.config.preset,
                intensity: cameraEffect.config.intensity,
                fragmentBody: cameraEffect.config.fragmentBody
            });
        }
        passes.push(...(this.postProcessStack?.list?.() || []));
        if (!passes.length) {
            if (manager.ownerToken === ownerToken) manager.reset(ownerToken);
            cameraEffect?.onStatus?.('ready', '');
            return true;
        }
        return manager.applyStack(ownerToken, passes, {
            onStatus: cameraEffect?.onStatus || null
        }) === true;
    },

    api: {
        async ensureGaussianSplatRenderer() {
            return await ensureGaussianSplatRenderer(this);
        },

        getNavigationCamera() {
            return this.navigationCamera || this.camera || null;
        },

        getRenderCamera() {
            return this.renderCamera || this.navigationCamera || this.camera || null;
        },

        getPerformanceStatus() {
            const quality = this.renderQualityManager?.getStatus?.();
            if (!quality) return null;
            const appliedShadowQuality = this._appliedShadowQuality
                || quality.effectiveShadowQuality;
            const appliedShadowQualityLabel = SHADOW_QUALITY_OPTIONS.find(
                ({ value }) => value === appliedShadowQuality
            )?.label || quality.effectiveShadowQualityLabel;
            return {
                ...quality,
                desiredEffectiveShadowQuality: quality.effectiveShadowQuality,
                desiredEffectiveShadowQualityLabel: quality.effectiveShadowQualityLabel,
                effectiveShadowQuality: appliedShadowQuality,
                effectiveShadowQualityLabel: appliedShadowQualityLabel,
                shadowsEnabled: appliedShadowQuality !== 'off',
                appliedShadowQuality,
                appliedShadowQualityLabel,
                appliedPixelRatio: this._appliedRenderPixelRatio,
                pending: this._renderQualityPending === true,
                xrPresenting: this.renderer?.xr?.isPresenting === true,
                render: this._lastRenderMetrics ? { ...this._lastRenderMetrics } : null
            };
        },

        setRenderQuality(value, { persist = true } = {}) {
            const manager = this.renderQualityManager;
            if (!manager) return null;
            if (manager.setRenderQuality(value)) this._applyRenderQuality('render-quality');
            const status = this.api.getPerformanceStatus();
            if (persist && status) {
                this.grid.modules.get('core.storage')?.api?.setUserSetting?.(
                    RENDER_QUALITY_SETTING,
                    status.renderQuality
                );
            }
            return status;
        },

        setShadowQuality(value, { persist = true } = {}) {
            const manager = this.renderQualityManager;
            if (!manager) return null;
            if (manager.setShadowQuality(value)) this._applyRenderQuality('shadow-quality');
            const status = this.api.getPerformanceStatus();
            if (persist && status) {
                this.grid.modules.get('core.storage')?.api?.setUserSetting?.(
                    SHADOW_QUALITY_SETTING,
                    status.shadowQuality
                );
            }
            return status;
        },

        // WindowManager uses this final pre-render seam so CSS3D surfaces and
        // their punch meshes adopt transforms after every ordinary module
        // (including components, physics, and navigation) has updated.
        usesPlacedDomRenderSeam() {
            return true;
        },

        getInteractionCamera() {
            return this.renderCamera || this.navigationCamera || this.camera || null;
        },

        getFlatlandModelView() {
            return this.flatlandModelView;
        },

        rotateFlatlandIsometric(direction) {
            if (this.flatlandModelView !== 'isometric' || ![1, -1].includes(direction)) return false;
            const turn = (this.flatlandIsometricTurn + direction + 4) % 4;
            this.flatlandIsometricTurn = turn;
            this.grid.storage?.set?.('flatlandIsometricTurn', turn);
            this.grid.modules.emit('camera:flatland-model-view-changed', { view: 'isometric', turn });
            return true;
        },

        setFlatlandModelView(view) {
            if (!FLATLAND_MODEL_VIEWS.includes(view) || view === this.flatlandModelView) return false;
            this.flatlandModelView = view;
            this.grid.storage?.set?.('flatlandModelView',view);
            this.grid.modules.emit('camera:flatland-model-view-changed',{view});
            return true;
        },

        isFlatlandPresentationActive() {
            return isFlatlandObjectPresentationActive(this);
        },

        getFlatlandPresentationMatrix(entity, baseMatrix, target = new THREE.Matrix4()) {
            return this.flatlandPresentationManager?.compose?.(
                entity,
                baseMatrix,
                target
            ) || null;
        },

        suspendFlatlandPresentation(entity) {
            return this.flatlandPresentationManager?.suspend?.(entity) === true;
        },

        resumeFlatlandPresentation(entity, options = {}) {
            return this.flatlandPresentationManager?.resume?.(entity, options) === true;
        },

        refreshFlatlandPresentation(entity) {
            return this.flatlandPresentationManager?.refreshEntity?.(entity) === true;
        },

        getPlacementScaleMultiplier() {
            return isFlatlandObjectPresentationActive(this)
                ? flatlandPlacementScaleMultiplier(this.flatlandViewHeight)
                : 1;
        },

        preparePlacementData(data) {
            return prepareFlatlandPlacementData(
                data,
                this.api.getPlacementScaleMultiplier()
            );
        },

        preparePlacementGraph(records) {
            return prepareFlatlandPlacementGraph(
                records,
                this.api.getPlacementScaleMultiplier()
            );
        },

        getPlacementPose(options = {}) {
            return resolveScenePlacementPose(this, options);
        },

        getCameraDirector() {
            return this.cameraDirector || null;
        },

        listBroadcastCameras() {
            return this.broadcastRenderer?.listCameras?.() || [];
        },

        selectBroadcastCamera(id, options) {
            return this.broadcastRenderer?.selectCamera?.(id, options) === true;
        },

        getBroadcastState() {
            return this.broadcastRenderer?.getState?.() || { running: false };
        },

        startBroadcastOutput(canvas, options) {
            if (!this.broadcastRenderer) throw new Error('Broadcast output is unavailable');
            return this.broadcastRenderer.start(canvas, options);
        },

        configureBroadcastOutput(options) {
            if (!this.broadcastRenderer) throw new Error('Broadcast output is unavailable');
            return this.broadcastRenderer.configure(options);
        },

        stopBroadcastOutput() {
            return this.broadcastRenderer?.stop?.() || { running: false };
        },

        setBroadcastActionConsent(enabled) {
            return this.broadcastRenderer?.setActionConsent?.(enabled) === true;
        },

        setBroadcastControlsEnabled(enabled) {
            return this.api.setBroadcastActionConsent(enabled);
        },

        setAuthoredCameraConsent(enabled, { persist = true } = {}) {
            const value = this.cameraDirector?.setAutomaticConsent?.(enabled === true) || false;
            if (persist) {
                this.grid.modules.get('core.storage')?.api
                    ?.setUserSetting?.('allowAuthoredCameras', value);
            }
            return value;
        },

        getRenderFeatureManager() {
            return this.renderFeatureManager || null;
        },

        getRenderFeatureDiagnostics() {
            return this.renderFeatureManager?.getDiagnostics?.() || null;
        },

        async registerShaderAsset(asset, options = {}) {
            return await this.shaderAssetManager?.register?.(asset, options) || null;
        },

        getShaderDiagnostics() {
            return this.shaderAssetManager?.getDiagnostics?.() || null;
        },

        async registerPostProcessAsset(asset, options = {}) {
            return await this.postProcessAssetManager?.register?.(asset, options) || null;
        },

        getPostProcessAssetDiagnostics() {
            return this.postProcessAssetManager?.getDiagnostics?.() || [];
        },

        applyPostProcessStack(ownerToken, passes = []) {
            if (ownerToken === null || ownerToken === undefined || !this.postProcessStack) {
                return null;
            }
            if (this._postProcessStackOwner !== ownerToken) {
                for (const handle of this._postProcessStackHandles || []) handle.destroy?.();
                this._postProcessStackHandles = [];
                this._postProcessStackOwner = ownerToken;
            } else {
                for (const handle of this._postProcessStackHandles || []) handle.destroy?.();
                this._postProcessStackHandles = [];
            }
            const failures = [];
            for (const [index, pass] of (Array.isArray(passes) ? passes : []).entries()) {
                try {
                    this._postProcessStackHandles.push(this.postProcessStack.register(
                        ownerToken,
                        { ...pass, id: pass?.id || `pass-${index}` }
                    ));
                } catch (error) {
                    failures.push({
                        id: pass?.id || `pass-${index}`,
                        error: String(error?.message || error)
                    });
                }
            }
            const active = this.postProcessStack.list();
            this._syncPostProcessPipeline();
            return { total: passes?.length || 0, active: active.length, failures };
        },

        resetPostProcessStack(ownerToken) {
            if (this._postProcessStackOwner !== ownerToken) return false;
            for (const handle of this._postProcessStackHandles || []) handle.destroy?.();
            this._postProcessStackHandles = [];
            this._postProcessStackOwner = null;
            this._syncPostProcessPipeline();
            return true;
        },

        getPostProcessStackStatus() {
            return {
                passes: this.postProcessStack?.diagnostics?.() || [],
                requirements: this.postProcessStack?.requirements?.() || [],
                renderer: this.postProcessManager?.getStatus?.() || null
            };
        },

        getCameraMode() {
            return this.cameraMode;
        },

        getViewMode() {
            return this.viewMode === 'flatland' ? 'flatland' : 'spatial';
        },

        setViewMode(mode, { persist = true } = {}) {
            const next = mode === 'flatland' ? 'flatland' : 'spatial';
            if (next === this.viewMode) return next;
            const changed = next === 'flatland'
                ? this._enterFlatland()
                : this._exitFlatland();
            if (!changed) return this.api.getViewMode();
            this._updateTargetingReticleVisibility();
            if (persist) {
                this.grid.modules.get('core.storage')?.api?.setUserSetting?.(
                    'viewMode',
                    next
                );
            }
            this.grid.modules.emit('camera:view-mode-changed', { mode: next });
            return next;
        },

        toggleFlatlandMode() {
            return this.api.setViewMode(
                this.viewMode === 'flatland' ? 'spatial' : 'flatland'
            );
        },

        getFlatlandViewHeight() {
            return normalizeFlatlandViewHeight(this.flatlandViewHeight);
        },

        setFlatlandViewHeight(value, { persist = true } = {}) {
            const next = normalizeFlatlandViewHeight(value, this.flatlandViewHeight);
            const changed = next !== this.flatlandViewHeight;
            this.flatlandViewHeight = next;
            if (changed) this._syncFlatlandCamera();
            if (persist) {
                this.grid.modules.get('core.storage')?.api?.setUserSetting?.(
                    'flatlandViewHeight',
                    next
                );
            }
            if (changed) {
                this.grid.modules.emit('camera:flatland-view-height-changed', {
                    viewHeight: next
                });
            }
            return next;
        },

        // Switch between first and third person. Persisted, and announced
        // on the bus so core.presence can show/hide the self avatar and UI
        // buttons can update.
        setCameraMode(mode, { persist = true } = {}) {
            if (mode !== 'first' && mode !== 'third') return this.cameraMode;
            if (this.viewMode === 'flatland') {
                this.api.setViewMode('spatial', { persist });
            }
            if (mode === this.cameraMode) return mode;
            this._cameraModeTransition = null;
            if (mode === 'third') {
                this._enterThirdPerson({
                    persistDistance: persist,
                    preserveRotation: true
                });
            } else {
                this._exitThirdPerson({ preserveRotation: true });
            }
            this._updateTargetingReticleVisibility();
            if (persist) {
                this.grid.modules.get('core.storage')?.api?.setUserSetting?.('cameraMode', mode);
            }
            this.grid.modules.emit('camera:mode-changed', { mode });
            return mode;
        },

        toggleCameraMode() {
            return this.api.setCameraMode(this.cameraMode === 'first' ? 'third' : 'first');
        },

        getAvatarOrbitOrigin() {
            return {
                avatarKey: this.avatarCameraKey,
                height: getAvatarOrbitOriginHeight(this, { posture: false }),
                currentHeight: getAvatarOrbitOriginHeight(this, { posture: false }) + getAvatarCameraHeightOffset(this),
                maxHeight: MAX_THIRD_PERSON_POSITION_OFFSET * getAvatarCameraScale(this),
                custom: Object.hasOwn(this.avatarOrbitOrigins || {}, this.avatarCameraKey)
            };
        },

        setAvatarOrbitOriginHeight(value, { avatarKey = this.avatarCameraKey, persist = true } = {}) {
            if (!avatarKey?.startsWith('vrm:') || avatarKey !== this.avatarCameraKey
                || typeof value !== 'number' || !Number.isFinite(value)) return null;
            const oldHeight = getFirstPersonCameraHeight(this.walkMode, this);
            const height = THREE.MathUtils.clamp(value / getAvatarCameraScale(this), 0, MAX_THIRD_PERSON_POSITION_OFFSET);
            this.avatarOrbitOrigins ||= {};
            this.avatarOrbitOrigins[avatarKey] = height;
            // The saved origin becomes the zero point for subsequent Y offsets.
            this.thirdPersonPositionOffset = { ...this.thirdPersonPositionOffset, y: 0 };
            if (this.cameraMode === 'first' && this.camera) {
                this.camera.position.y += getFirstPersonCameraHeight(this.walkMode, this) - oldHeight;
                this.camera.updateMatrixWorld?.(true);
            }
            if (this.cameraMode === 'third') this._syncThirdPersonCamera();
            this._updateTargetingReticleVisibility();
            if (persist) {
                const storage = this.grid.modules.get('core.storage')?.api;
                storage?.setUserSetting?.('avatarOrbitOrigins', { ...this.avatarOrbitOrigins });
                this._persistAvatarCameraHeight?.();
                storage?.setUserSetting?.('thirdPersonPositionOffset', { ...this.thirdPersonPositionOffset });
            }
            this._emitThirdPersonOffsetsChanged();
            return this.api.getAvatarOrbitOrigin();
        },

        resetAvatarOrbitOrigin({ avatarKey = this.avatarCameraKey } = {}) {
            if (!avatarKey?.startsWith('vrm:') || avatarKey !== this.avatarCameraKey) return null;
            const height = this.api.getAvatarOrbitOrigin().currentHeight;
            const y = height / getAvatarCameraScale(this) - AVATAR_DISC_CENTER_HEIGHT;
            if (Math.abs(y) > MAX_THIRD_PERSON_POSITION_OFFSET) return null;
            delete this.avatarOrbitOrigins?.[avatarKey];
            // Transfer the baseline into Y without changing the eye/orbit height.
            this.thirdPersonPositionOffset = { ...this.thirdPersonPositionOffset, y };
            if (this.cameraMode === 'third') this._syncThirdPersonCamera();
            this._updateTargetingReticleVisibility();
            this._persistAvatarCameraHeight?.();
            const storage = this.grid.modules.get('core.storage')?.api;
            storage?.setUserSetting?.('thirdPersonPositionOffset', { ...this.thirdPersonPositionOffset });
            storage?.setUserSetting?.('avatarOrbitOrigins', { ...this.avatarOrbitOrigins });
            this._emitThirdPersonOffsetsChanged();
            return this.api.getAvatarOrbitOrigin();
        },

        captureAvatarOrbitOrigin({ avatarKey = this.avatarCameraKey } = {}) {
            const height = this.api.getAvatarOrbitOrigin().currentHeight;
            if (height < 0 || height > MAX_THIRD_PERSON_POSITION_OFFSET * getAvatarCameraScale(this)) return null;
            return this.api.setAvatarOrbitOriginHeight(height, { avatarKey });
        },

        getThirdPersonOffsets() {
            return {
                position: { ...this.thirdPersonPositionOffset },
                rotation: { ...this.thirdPersonRotationOffset }
            };
        },

        setThirdPersonPositionOffset(value, { persist = true } = {}) {
            const next = normalizeThirdPersonPositionOffset(
                value,
                this.thirdPersonPositionOffset
            );
            const changed = ['x', 'y', 'z'].some(
                (axis) => next[axis] !== this.thirdPersonPositionOffset?.[axis]
            );
            const previousHeight = getFirstPersonCameraHeight(this.walkMode, this);
            this.thirdPersonPositionOffset = next;
            if (this.cameraMode === 'first' && this.camera) {
                this.camera.position.y += getFirstPersonCameraHeight(this.walkMode, this) - previousHeight;
                this.camera.updateMatrixWorld?.(true);
            }
            if (this.cameraMode === 'third') this._syncThirdPersonCamera();
            this._updateTargetingReticleVisibility();
            if (persist) {
                this._persistAvatarCameraHeight?.();
                this.grid.modules.get('core.storage')?.api?.setUserSetting?.(
                    'thirdPersonPositionOffset',
                    { ...next }
                );
            }
            if (changed) this._emitThirdPersonOffsetsChanged();
            return { ...next };
        },

        setThirdPersonRotationOffset(value, { persist = true } = {}) {
            const next = normalizeThirdPersonRotationOffset(
                value,
                this.thirdPersonRotationOffset
            );
            const changed = ['x', 'y', 'z'].some(
                (axis) => next[axis] !== this.thirdPersonRotationOffset?.[axis]
            );
            this.thirdPersonRotationOffset = next;
            if (changed) this._thirdPersonHandoffQuaternion = null;
            if (this.cameraMode === 'third') this._syncThirdPersonCamera();
            this._updateTargetingReticleVisibility();
            if (persist) {
                this.grid.modules.get('core.storage')?.api?.setUserSetting?.(
                    'thirdPersonRotationOffset',
                    { ...next }
                );
            }
            if (changed) this._emitThirdPersonOffsetsChanged();
            return { ...next };
        },

        resetThirdPersonOffsets() {
            const position = this.api.setThirdPersonPositionOffset(
                DEFAULT_THIRD_PERSON_POSITION_OFFSET
            );
            const rotation = this.api.setThirdPersonRotationOffset(
                DEFAULT_THIRD_PERSON_ROTATION_OFFSET
            );
            return { position, rotation };
        },

        getCrouchState() {
            return { crouching: this.crouching === true, amount: this.crouchAmount || 0, toggle: this.crouchToggle === true };
        },

        getWalkMode() {
            return this.walkMode === true;
        },

        setWalkMode(enabled, {
            persist = true,
            updatePreference = true
        } = {}) {
            const next = enabled === true;
            this.walkInputVelocity = null;
            this._resetWalkTapGesture();
            if (updatePreference) {
                if (!this._restoringWalkPreference) this._walkSettingTouched = true;
                this._preferredWalkMode = next;
            }
            if (next === (this.walkMode === true)) {
                const position = this._getMovementPosition?.() || this.camera?.position;
                if (next && position) {
                    recoverWalkSupport(this, walkBodyHeight(this), { cameraAuthored: true });
                    this._teleportWalkPhysicsController?.(position);
                }
                else if (!next) this._removeWalkPhysicsController?.();
                return next;
            }

            if (!next) { this._crouchLatched = false; this._setCrouching?.(false, { force: true }); }
            this.walkMode = next;
            if (this.velocity) this.velocity.y = 0;
            this.walkVerticalVelocity = 0;
            const movementPosition = this._getMovementPosition?.() || this.camera?.position;
            if (next && movementPosition) {
                // Legacy camera-authored spawns may name the supporting floor.
                // Recover a nearby valid top instead of placing the feet below it.
                this.walkGrounded = recoverWalkSupport(this, walkBodyHeight(this), { cameraAuthored: true });
            } else {
                this.walkGrounded = false;
            }
            if (next && movementPosition) {
                this._teleportWalkPhysicsController?.(movementPosition);
            } else {
                this._removeWalkPhysicsController?.();
            }
            if (this.cameraMode === 'third') this._syncThirdPersonCamera?.();

            if (persist) {
                this.grid.modules.get('core.storage')?.api?.setUserSetting?.('walkMode', next);
            }
            this.grid.modules.emit('camera:walk-mode-changed', { enabled: next });
            return next;
        },

        toggleWalkMode() {
            return this.api.setWalkMode(!this.walkMode);
        },

        // Local navigation only: edit the player root without changing view offsets.
        setPlayerPosition(position) {
            if (!this.camera || !['x', 'y', 'z'].every(axis => typeof position?.[axis] === 'number'
                && Number.isFinite(position[axis]) && Math.abs(position[axis]) <= 1e6)) return false;
            const isFlatland = this.viewMode === 'flatland' && this.flatlandPlayerPosition;
            if (isFlatland) {
                this.flatlandPlayerPosition.copy(position);
                this._groundFlatlandPlayer(); this._syncFlatlandCamera();
            } else if (this.cameraMode === 'third' && this.thirdPersonPlayerPosition) {
                this.thirdPersonPlayerPosition.copy(position); this._syncThirdPersonCamera();
            } else {
                this.camera.position.copy(position);
                this.camera.position.y += getFirstPersonCameraHeight(this.walkMode, this);
                this.camera.updateMatrixWorld?.(true);
            }
            // The active Walk Mode controller owns the next movement step.
            // Teleport it through the same reset boundary as Go To or it
            // would restore its pre-edit position on the following frame.
            this.velocity?.set?.(0, 0, 0); this.walkVerticalVelocity = 0;
            this._resetWalkTapGesture?.();
            // Flatland is already grounded and synced above. resetMovement()
            // would replace that anchor and facing with the retained 3D camera.
            if (!isFlatland) this.api?.resetMovement?.();
            return true;
        },

        resetMovement(options) {
            // Go To already replaced the camera orientation. Forget the old
            // bank without rotating the new view. Position-only moves keep it.
            if (options?.viewReplaced === true) this._clearFlightRoll({ viewReplaced: true });
            this.walkInputVelocity = null;
            if (this.viewMode === 'flatland' && this.flatlandPlayerPosition) {
                // Legacy navigation/spawn APIs write scene.camera directly and
                // then call resetMovement(). Adopt that X/Z destination into
                // the Flatland player anchor while keeping its Y grounded.
                if (this.camera?.position) {
                    this.flatlandPlayerPosition.copy(this.camera.position);
                    const orientation = new THREE.Euler().setFromQuaternion(
                        this.camera.quaternion,
                        'YXZ'
                    );
                    this.flatlandPlayerYaw = orientation.y;
                    this._groundFlatlandPlayer();
                }
                this.velocity?.set?.(0, 0, 0);
                this.walkVerticalVelocity = 0;
                this._resetWalkTapGesture();
                this._syncFlatlandCamera();
                return true;
            }
            // Navigation and spawn-point APIs historically update the public
            // camera first and then call resetMovement(). Capture that direct
            // write before syncing the third-person rig back around its anchor.
            this._reconcileExternalThirdPersonCameraChange?.();
            this.velocity?.set?.(0, 0, 0);
            this.walkVerticalVelocity = 0;
            this._resetWalkTapGesture();
            const movementPosition = this._getMovementPosition?.() || this.camera?.position;
            if (this.walkMode && movementPosition) {
                this.walkGrounded = recoverWalkSupport(this, walkBodyHeight(this), { cameraAuthored: true });
            } else {
                this.walkGrounded = false;
            }
            if (this.walkMode && movementPosition) {
                this._teleportWalkPhysicsController?.(movementPosition);
            } else {
                this._removeWalkPhysicsController?.();
            }
            if (this.cameraMode === 'third') this._syncThirdPersonCamera?.();
            return true;
        },

        registerWalkCollider(ownerToken, value = {}) {
            if (ownerToken === null || ownerToken === undefined || !this.walkColliders) return false;
            const collider = normalizeWalkCollider(value);
            this.walkColliders.set(ownerToken, collider);
            this._syncWalkPhysicsCollider?.(ownerToken, collider);
            return true;
        },

        getWalkColliderRegistryToken() {
            return this._walkColliderRegistryToken;
        },

        updateWalkCollider(ownerToken, value = {}) {
            if (ownerToken === null || ownerToken === undefined || !this.walkColliders) return false;
            const collider = normalizeWalkCollider(value);
            this.walkColliders.set(ownerToken, collider);
            this._syncWalkPhysicsCollider?.(ownerToken, collider);
            return true;
        },

        unregisterWalkCollider(ownerToken) {
            if (ownerToken === null || ownerToken === undefined || !this.walkColliders) return false;
            const removed = this.walkColliders.delete(ownerToken);
            if (removed) this._unregisterWalkPhysicsCollider?.(ownerToken);
            return removed;
        },

        getCameraFov() {
            return normalizeCameraFov(this.camera?.fov);
        },

        renderFrame(deltaTime = 0) {
            const render = (frame = null) => {
                const camera = this.renderCamera || this.navigationCamera || this.camera;
                if (!this.renderer || !this.scene || !camera) return;
                const rendererInfoFrame = beginRendererInfoFrame(this.renderer);
                try {
                    // One extra view of the same final simulation state. Render
                    // it before the editor seam, which restores camera-dependent
                    // DOM/helper presentation for the user's visible frame.
                    this.broadcastRenderer?.renderFrame?.();
                    this.flatlandPresentationManager?.applyAll?.();
                    // Placed-window punch meshes clear canvas pixels to alpha 0
                    // and belong only in the frame the user composites with the
                    // DOM underlay. Only the main render camera enables their
                    // layer; probes, minimap, and capture paths keep real pixels.
                    camera.layers?.enable?.(PLACED_WINDOW_PUNCH_LAYER);
                    const scheduledDelta = Number(frame?.delta);
                    const renderDelta = frame && Number.isFinite(scheduledDelta)
                        ? scheduledDelta
                        : deltaTime;
                    this.grid.modules.emit?.('scene:before-render', {
                        scene: this.scene,
                        renderer: this.renderer,
                        camera,
                        deltaTime: renderDelta
                    });
                    this.updateHover?.();
                    this.postProcessManager?.setCamera?.(camera);
                    const clear = this.cameraDirector?.getClearSettings?.() || { mode: 'space' };
                    const previousBackground = this.scene.background;
                    const previousColor = this.renderer.getClearColor?.(new THREE.Color())?.clone?.();
                    const previousAlpha = this.renderer.getClearAlpha?.();
                    if (clear.mode === 'color' || clear.mode === 'transparent') {
                        this.scene.background = null;
                        this.renderer.setClearColor?.(
                            clear.color || '#000000',
                            clear.mode === 'transparent' ? 0 : clear.alpha
                        );
                    }
                    try {
                        if (this.postProcessManager) this.postProcessManager.render(renderDelta);
                        else this.renderer.render(this.scene, camera);
                        if (this._pendingColorSample) {
                            const sample = this._pendingColorSample;
                            this._pendingColorSample = null;
                            sample();
                        }
                    } finally {
                        if (clear.mode === 'color' || clear.mode === 'transparent') {
                            this.scene.background = previousBackground;
                            if (previousColor) this.renderer.setClearColor?.(
                                previousColor,
                                Number.isFinite(previousAlpha) ? previousAlpha : 1
                            );
                        }
                    }
                } finally {
                    this._lastRenderMetrics = endRendererInfoFrame(rendererInfoFrame);
                }
            };
            // Component simulation runs at core.components' ordinary module
            // update slot. Complete only the render-side phases here, after all
            // module updates, so entity state is current at the renderer seam.
            const components = this.grid.modules.get('core.components');
            if (components?.api?.runScheduledRenderFrame?.(render) !== true) render();
            return true;
        },

        // Draw the current local camera into a small, detached 2D canvas.
        // Rendering and framebuffer access stay scene-owned; callers receive
        // only the pixels they need for thumbnails or other local UI.
        captureCameraFrame({ width = 640, height = 360 } = {}) {
            const camera = this.renderCamera || this.navigationCamera || this.camera;
            if (!this.renderer || !this.scene || !camera) return null;
            this.flatlandPresentationManager?.applyAll?.();
            const outputWidth = Math.round(THREE.MathUtils.clamp(Number(width) || 640, 1, 1920));
            const outputHeight = Math.round(THREE.MathUtils.clamp(Number(height) || 360, 1, 1080));

            this.postProcessManager?.setCamera?.(camera);
            // Thumbnails must show real scene pixels, not the alpha-0 holes
            // punched for the DOM window underlay (the DOM is not part of
            // this canvas), so the capture render skips the punch layer.
            const punchLayerEnabled = camera.layers?.isEnabled?.(PLACED_WINDOW_PUNCH_LAYER) === true;
            camera.layers?.disable?.(PLACED_WINDOW_PUNCH_LAYER);
            try {
                if (this.postProcessManager) this.postProcessManager.render(0);
                else this.renderer.render(this.scene, camera);
                const source = this.renderer.domElement;
                const sourceWidth = Number(source?.width);
                const sourceHeight = Number(source?.height);
                if (!source || !sourceWidth || !sourceHeight) return null;

                const output = document.createElement('canvas');
                output.width = outputWidth;
                output.height = outputHeight;
                const context = output.getContext('2d', { alpha: false });
                if (!context) return null;

                const sourceAspect = sourceWidth / sourceHeight;
                const targetAspect = outputWidth / outputHeight;
                let sx = 0;
                let sy = 0;
                let sw = sourceWidth;
                let sh = sourceHeight;
                if (sourceAspect > targetAspect) {
                    sw = sourceHeight * targetAspect;
                    sx = (sourceWidth - sw) / 2;
                } else if (sourceAspect < targetAspect) {
                    sh = sourceWidth / targetAspect;
                    sy = (sourceHeight - sh) / 2;
                }

                context.fillStyle = '#111111';
                context.fillRect(0, 0, outputWidth, outputHeight);
                context.imageSmoothingEnabled = true;
                context.imageSmoothingQuality = 'high';
                context.drawImage(source, sx, sy, sw, sh, 0, 0, outputWidth, outputHeight);
                return output;
            } finally {
                if (punchLayerEnabled) {
                    camera.layers.enable(PLACED_WINDOW_PUNCH_LAYER);
                    // The capture rendered into the visible canvas. Restore
                    // the punched composite synchronously so Chromium never
                    // presents a portal-free flash, including early returns
                    // and failed capture renders.
                    try {
                        this.grid?.modules?.emit?.('scene:before-render', {
                            scene: this.scene,
                            renderer: this.renderer,
                            camera,
                            deltaTime: 0
                        });
                        if (this.postProcessManager) this.postProcessManager.render(0);
                        else this.renderer.render(this.scene, camera);
                    } catch { /* the next scheduled frame remains authoritative */ }
                }
            }
        },

        // Independent scene-only POV. The user camera, visible framebuffer,
        // post-processing camera and immersive frame ownership stay untouched.
        captureViewFrame({ position, rotation = {}, width = 960, height = 540, fov = 75, excludeEntityId = null } = {}) {
            if (this.renderer?.xr?.isPresenting) throw new Error('Scene POV capture is unavailable during immersive XR');
            if (!this.renderer || !this.scene) return null;
            if (!['x', 'y', 'z'].every(axis => Number.isFinite(position?.[axis]) && Math.abs(position[axis]) <= 10000)
                || !['x', 'y', 'z'].every(axis => Number.isFinite(rotation[axis] ?? 0))) throw new Error('Invalid capture pose');
            const w = Math.round(THREE.MathUtils.clamp(Number(width) || 960, 1, 1280));
            const h = Math.round(THREE.MathUtils.clamp(Number(height) || 540, 1, 720));
            const camera = new THREE.PerspectiveCamera(THREE.MathUtils.clamp(Number(fov) || 75, 35, 110), w / h, 0.05, 10000);
            camera.position.set(position.x, position.y, position.z);
            camera.rotation.set(rotation.x || 0, rotation.y || 0, rotation.z || 0, 'YXZ');
            camera.layers.disable(PLACED_WINDOW_PUNCH_LAYER);
            const renderer = this.renderer;
            const previousTarget = renderer.getRenderTarget();
            const previousFace = renderer.getActiveCubeFace?.() || 0;
            const previousLevel = renderer.getActiveMipmapLevel?.() || 0;
            const viewport = renderer.getViewport(new THREE.Vector4());
            const scissor = renderer.getScissor(new THREE.Vector4());
            const scissorTest = renderer.getScissorTest();
            const autoClear = renderer.autoClear;
            const hidden = [];
            const linearTarget = new THREE.WebGLRenderTarget(w, h, { depthBuffer: true, type: THREE.HalfFloatType });
            const target = new THREE.WebGLRenderTarget(w, h, { depthBuffer: false });
            const outputPass = new OutputPass();
            try {
                if (excludeEntityId) this.scene.traverse(object => {
                    if (object.userData?.entityId === excludeEntityId && object.visible) {
                        hidden.push(object);
                        object.visible = false;
                    }
                });
                const entityRoot = excludeEntityId && this.grid?.modules?.get('core.entities')?.api?.get?.(excludeEntityId)?.mesh;
                if (entityRoot?.visible) { hidden.push(entityRoot); entityRoot.visible = false; }
                renderer.setRenderTarget(linearTarget);
                renderer.setViewport(0, 0, w, h);
                renderer.setScissorTest(false);
                renderer.autoClear = true;
                renderer.render(this.scene, camera);
                // Render targets contain linear HDR values. Apply the same
                // exposure, tone mapping and output color conversion as the
                // visible view before reading display-ready image bytes.
                outputPass.render(renderer, target, linearTarget, 0, false);
                const pixels = new Uint8Array(w * h * 4);
                renderer.readRenderTargetPixels(target, 0, 0, w, h, pixels);
                const canvas = document.createElement('canvas');
                canvas.width = w; canvas.height = h;
                const context = canvas.getContext('2d');
                if (!context) return null;
                const frame = context.createImageData(w, h);
                for (let y = 0; y < h; y++) frame.data.set(pixels.subarray((h - y - 1) * w * 4, (h - y) * w * 4), y * w * 4);
                context.putImageData(frame, 0, 0);
                return canvas;
            } finally {
                for (const object of hidden) object.visible = true;
                renderer.autoClear = autoClear;
                renderer.setRenderTarget(previousTarget, previousFace, previousLevel);
                renderer.setViewport(viewport);
                renderer.setScissor(scissor);
                renderer.setScissorTest(scissorTest);
                target.dispose();
                linearTarget.dispose();
                outputPass.dispose();
            }
        },

        // Apply FOV immediately so sliders can preview without queuing a
        // storage write for every pixel. The UI persists once the gesture
        // commits by calling this again with the default persist option.
        setCameraFov(value, { persist = true } = {}) {
            const previous = this.api.getCameraFov();
            const fov = normalizeCameraFov(value, previous);
            if (this.camera && fov !== previous) {
                this.camera.fov = fov;
                this.camera.updateProjectionMatrix();
                this.grid.modules.emit('camera:fov-changed', { fov });
            }
            if (persist) {
                this.grid.modules.get('core.storage')?.api?.setUserSetting?.('cameraFov', fov);
            }
            return fov;
        },

        applyCameraEffects(ownerToken, value = {}, options = {}) {
            if (ownerToken === null || ownerToken === undefined || !this.postProcessManager) {
                return false;
            }
            let config;
            try {
                config = normalizeCameraEffectConfig(value);
            } catch (error) {
                options.onStatus?.('error', String(error?.message || error));
                return false;
            }
            this._cameraEffectState = {
                ownerToken,
                config,
                onStatus: typeof options.onStatus === 'function' ? options.onStatus : null
            };
            return this._syncPostProcessPipeline();
        },

        resetCameraEffects(ownerToken) {
            if (!this._cameraEffectState || this._cameraEffectState.ownerToken !== ownerToken) {
                return false;
            }
            this._cameraEffectState = null;
            return this._syncPostProcessPipeline();
        },

        getCameraEffectsStatus() {
            return this.postProcessManager?.getStatus?.() || {
                enabled: false,
                customShadersAllowed: false,
                active: false,
                preset: 'none',
                blocked: false,
                warning: '',
                error: 'Camera effects are unavailable'
            };
        },

        // Environment writers use opaque, per-runtime owner tokens. A reset
        // from an older runtime is ignored once a replacement has applied its
        // state, preventing stale async cleanup from erasing the new space's
        // environment. Beyond the two lights, `value` also accepts renderer
        // environment options: toneMapping ('aces'|'none'), exposure, fog
        // ({ enabled, color, near, far }), keyCastShadow, and shadowCatcher.
        // The directional sun accepts either its legacy `directionalPosition`
        // or a normalized `directionalDirection` describing where rays travel.
        applyLighting(ownerToken, value = {}) {
            if (ownerToken === null || ownerToken === undefined
                || !this.hemisphereLight || !this.directionalLight) return false;
            const lighting = normalizeSceneLighting(value);
            this.hemisphereLight.color.set(lighting.hemisphereSkyColor);
            this.hemisphereLight.groundColor.set(lighting.hemisphereGroundColor);
            this.hemisphereLight.intensity = lighting.hemisphereIntensity;
            this.directionalLight.color.set(lighting.directionalColor);
            this.directionalLight.intensity = lighting.directionalIntensity;
            this.directionalLight.position.set(
                lighting.directionalPosition.x,
                lighting.directionalPosition.y,
                lighting.directionalPosition.z
            );
            fitKeyLightShadowCamera(this.directionalLight);
            applyMoonLight(this.moonLight, value.moonLight);
            applySceneEnvironment(this, value);
            this._lightingOwner = ownerToken;
            return true;
        },

        resetLighting(ownerToken) {
            if (ownerToken === null || ownerToken === undefined
                || this._lightingOwner !== ownerToken
                || !this.hemisphereLight || !this.directionalLight) return false;
            const lighting = normalizeSceneLighting();
            this.hemisphereLight.color.set(lighting.hemisphereSkyColor);
            this.hemisphereLight.groundColor.set(lighting.hemisphereGroundColor);
            this.hemisphereLight.intensity = lighting.hemisphereIntensity;
            this.directionalLight.color.set(lighting.directionalColor);
            this.directionalLight.intensity = lighting.directionalIntensity;
            this.directionalLight.position.set(
                lighting.directionalPosition.x,
                lighting.directionalPosition.y,
                lighting.directionalPosition.z
            );
            fitKeyLightShadowCamera(this.directionalLight);
            applyMoonLight(this.moonLight, null);
            applySceneEnvironment(this, DEFAULT_SCENE_ENVIRONMENT);
            this._lightingOwner = null;
            return true;
        },

        // The scene borrows textures: the caller retains responsibility for
        // disposal. Passing { color } applies a fallback while a texture is
        // loading; the same owner may later replace it with { color, texture }.
        // Animated equirectangular sources pass { live: true } to bypass
        // Three's one-time cubemap conversion and sample the texture directly.
        // Still equirectangular sources may pass { environment: true } to
        // also drive image-based lighting through scene.environment.
        renderAtmosphereTexture(generator, config, now) {
            if (!this.renderer) throw new Error('Sky rendering is unavailable');
            return generator.render(this.renderer, config, now);
        },

        applyAtmosphere(ownerToken, value = {}) {
            if (ownerToken == null || !this.scene || !value.texture?.isTexture) return false;
            const explicitOwner = this._backgroundOwner;
            const oldAtmosphere = this._atmosphere;
            this._atmosphere = { ownerToken, value };
            if (explicitOwner == null || explicitOwner === oldAtmosphere?.ownerToken) {
                return this.api.applyBackground(ownerToken, value);
            }
            return true;
        },

        resetAtmosphere(ownerToken) {
            if (ownerToken == null || this._atmosphere?.ownerToken !== ownerToken) return false;
            this._atmosphere = null;
            if (this._backgroundOwner === ownerToken) this.api.resetBackground(ownerToken);
            return true;
        },

        applyBackground(ownerToken, value = {}) {
            if (ownerToken === null || ownerToken === undefined || !this.scene) return false;
            const directTexture = value?.isTexture ? value : null;
            const configuredTexture = value?.texture?.isTexture ? value.texture : null;
            const texture = directTexture || configuredTexture;
            const color = value && typeof value === 'object' && !value.isColor && !value.isTexture
                ? value.color
                : value;
            const backgroundColor = splitSerializedColor(
                normalizeSceneColor(color, DEFAULT_SCENE_BACKGROUND_COLOR),
                DEFAULT_SCENE_BACKGROUND_COLOR
            );
            const liveTexture = !!texture && value?.live === true;
            const backgroundMaterial = this.liveEquirectangularBackground?.material;
            const toneMapped = value?.dynamicEnvironment === true;
            if (backgroundMaterial) {
                const procedural = !!value?.proceduralUniforms;
                const wasProcedural = backgroundMaterial.defines?.GRID_PROCEDURAL_SKY === 1;
                if (procedural) {
                    backgroundMaterial.defines ||= {};
                    backgroundMaterial.defines.GRID_PROCEDURAL_SKY = 1;
                    Object.assign(backgroundMaterial.uniforms,value.proceduralUniforms);
                } else if (backgroundMaterial.defines) delete backgroundMaterial.defines.GRID_PROCEDURAL_SKY;
                if (procedural !== wasProcedural) backgroundMaterial.needsUpdate = true;
            }
            if (backgroundMaterial && backgroundMaterial.toneMapped !== toneMapped) {
                backgroundMaterial.toneMapped = toneMapped;
                backgroundMaterial.needsUpdate = true;
            }
            this._backgroundTexture = texture;
            this._backgroundLive = liveTexture;
            this._backgroundColor = backgroundColor;
            // A Three.js Color background is always opaque. Transparent solid
            // backgrounds therefore use the renderer's alpha-enabled clear
            // color. Texture presentation is selected by view mode: stills
            // keep Three's cached path in spatial mode, while all Flatland
            // textures use the world-origin direct-mapped plane.
            if (!syncSceneBackgroundPresentation(this)) return false;
            // Live textures never enter scene.environment: PMREM would freeze
            // a video/GIF on its first prefiltered frame, exactly like the
            // cached background cubemap conversion.
            this.scene.environment = texture && (!liveTexture || value?.dynamicEnvironment === true) && value?.environment === true
                ? (value?.environmentTexture?.isTexture ? value.environmentTexture : texture)
                : null;
            this.renderer?.setClearColor?.(backgroundColor.rgb, backgroundColor.alpha);
            this._backgroundOwner = ownerToken;
            return true;
        },

        resetBackground(ownerToken) {
            if (ownerToken === null || ownerToken === undefined
                || this._backgroundOwner !== ownerToken || !this.scene) return false;
            this._backgroundTexture = null;
            this._backgroundLive = false;
            this._backgroundColor = splitSerializedColor(
                DEFAULT_SCENE_BACKGROUND_COLOR,
                DEFAULT_SCENE_BACKGROUND_COLOR
            );
            syncSceneBackgroundPresentation(this);
            this.scene.environment = null;
            this.renderer?.setClearColor?.(DEFAULT_SCENE_BACKGROUND_COLOR, 1);
            this._backgroundOwner = null;
            if (this._atmosphere) this.api.applyBackground(this._atmosphere.ownerToken, this._atmosphere.value);
            return true;
        },

        // Grid/floor resources are owned by core.scene. The component may
        // lend one texture, but the scene only assigns it to its material and
        // never disposes it. Independent visibility toggles support a hidden
        // floor, texture-only, texture-plus-lines, and solid-under-lines.
        getGridFloorBounds() {
            return { ...normalizeGridFloor(this._gridFloorBounds) };
        },

        applyGridAppearance(ownerToken, value = {}) {
            if (ownerToken === null || ownerToken === undefined
                || !this.gridHelper || !this.gridFloorBackground
                || !this.gridFloorTexture) return false;
            applySceneGridResources(this, value);
            this._gridOwner = ownerToken;
            return true;
        },

        resetGridAppearance(ownerToken) {
            if (ownerToken === null || ownerToken === undefined
                || this._gridOwner !== ownerToken
                || !this.gridHelper || !this.gridFloorBackground
                || !this.gridFloorTexture) return false;
            applySceneGridResources(this, DEFAULT_SCENE_GRID);
            this._gridOwner = null;
            return true;
        },

        // Lends the floor surface material to whichever runtime currently owns
        // the grid appearance, so an authored floor shader can install its own
        // compile hook. The scene keeps ownership: the borrower restores the
        // material and never disposes it.
        getGridFloorMaterial(ownerToken) {
            if (ownerToken === null || ownerToken === undefined
                || this._gridOwner !== ownerToken) return null;
            return this.gridFloorTexture?.material || null;
        },

        // Viewer-local presentation only. Third person stays fully opaque;
        // only the camera-mode handoff fades the avatar along with the rig.
        getLocalAvatarOpacity() {
            if (this.viewMode === 'flatland') return 1;
            if (this.cameraMode !== 'third') return 0;
            if (!this.avatarCameraKey?.startsWith('vrm:')) return 1;
            return this._getCameraModeTransitionBlend();
        },

        // Where the player "is" for presence, avatars, trigger volumes, and
        // other spatial features. Third person returns its stable avatar
        // root; first person converts its camera height back to that root.
        getPlayerPose() {
            if (!this.camera) return null;
            if (this.renderer?.xr?.isPresenting) {
                const tracked = this.grid?.modules?.get?.('core.webxr')?.avatarTracking?.getPlayerPose?.();
                if (tracked) return tracked;
            }
            if (this.viewMode === 'flatland' && this.flatlandPlayerPosition) {
                const position = this.flatlandPlayerPosition;
                return {
                    position: { x: position.x, y: position.y, z: position.z },
                    rotation: { x: 0, y: Number(this.flatlandPlayerYaw) || 0, z: 0 }
                };
            }
            if (this.cameraMode === 'third' && this.thirdPersonPlayerPosition) {
                const orientation = new THREE.Euler().setFromQuaternion(
                    this.thirdPersonPlayerQuaternion || this.camera.quaternion,
                    'YXZ'
                );
                const position = this.thirdPersonPlayerPosition;
                return {
                    position: { x: position.x, y: position.y, z: position.z },
                    rotation: { x: orientation.x, y: this.spatialPlayerYaw ??= orientation.y, z: orientation.z }
                };
            }

            const orientation = new THREE.Euler().setFromQuaternion(
                this.camera.quaternion,
                'YXZ'
            );
            const rotation = { x: orientation.x, y: this.spatialPlayerYaw ??= orientation.y, z: orientation.z };
            const position = this.camera.position.clone();
            // Decode the camera eye origin back into the stable player root.
            // Presence publishes the body root so a first/third-person
            // handoff cannot move peers to the name label.
            position.y -= getFirstPersonCameraHeight(this.walkMode, this);
            return {
                position: { x: position.x, y: position.y, z: position.z },
                rotation
            };
        }
    },

    _setNavigationCamera(camera, reason = 'navigation-camera-changed') {
        if (!camera?.isCamera) return false;
        const previous = this.navigationCamera;
        if (camera === previous) return true;
        this.navigationCamera = camera;
        let changed = true;
        if (this.cameraDirector?.setNavigationCamera) {
            changed = this.cameraDirector.setNavigationCamera(camera, { reason });
        } else {
            this.renderCamera = camera;
            this.postProcessManager?.setCamera?.(camera);
            syncSceneBackgroundPresentation(this);
        }
        if (changed !== false) {
            this.grid?.modules?.emit?.('camera:navigation-changed', {
                camera,
                previous,
                reason
            });
        }
        return changed !== false;
    },

    _groundFlatlandPlayer() {
        const position = this.flatlandPlayerPosition;
        if (!position) return false;
        const groundY = computeWalkGroundY(
            this.walkColliders?.values?.() || [],
            position.x,
            position.z,
            position.y + WALK_STEP_HEIGHT,
            this._gridFloorBounds
        );
        if (Number.isFinite(groundY)) position.y = groundY;
        return true;
    },

    _syncFlatlandCamera() {
        const camera = this.flatlandCamera;
        const position = this.flatlandPlayerPosition;
        if (!camera || !position) return false;
        const width = Number(globalThis.window?.innerWidth) || 1;
        const height = Number(globalThis.window?.innerHeight) || 1;
        updateFlatlandCameraProjection(camera, this.flatlandViewHeight, width / height);
        camera.up.set(0, 0, -1);
        camera.position.set(
            position.x,
            position.y + FLATLAND_CAMERA_ALTITUDE,
            position.z
        );
        camera.lookAt(position.x, position.y, position.z);
        camera.updateMatrixWorld?.(true);
        return true;
    },

    _enterFlatland() {
        if (this.viewMode === 'flatland' || !this.flatlandCamera || !this.camera) return false;
        this._clearFlightRoll?.();
        this._reconcileExternalThirdPersonCameraChange?.();
        const pose = this.api.getPlayerPose?.();
        if (pose?.position) this.flatlandPlayerPosition.copy(pose.position);
        if (Number.isFinite(pose?.rotation?.y)) this.flatlandPlayerYaw = pose.rotation.y;
        this._groundFlatlandPlayer();
        this.viewMode = 'flatland';
        this.walkInputVelocity = null;
        syncSceneBackgroundPresentation(this);
        this.velocity?.set?.(0, 0, 0);
        this.freeLookDelta.x = 0;
        this.freeLookDelta.y = 0;
        this._freeLookRequested = false;
        if (globalThis.document?.pointerLockElement) {
            globalThis.document.exitPointerLock?.();
        }
        this._syncFlatlandCamera();
        this._setNavigationCamera(this.flatlandCamera, 'flatland-enter');
        return true;
    },

    _exitFlatland() {
        if (this.viewMode !== 'flatland' || !this.flatlandPlayerPosition || !this.camera) {
            return false;
        }
        this.flatlandPresentationManager?.restoreAll?.();
        this._endFlatlandPan?.();
        if (this.flatlandPanDelta) this.flatlandPanDelta.x = this.flatlandPanDelta.y = 0;
        const position = this.flatlandPlayerPosition;
        if (this.cameraMode === 'third' && this.thirdPersonPlayerPosition) {
            this.thirdPersonPlayerPosition.copy(position);
        } else {
            this.camera.position.copy(position);
            this.camera.position.y += getFirstPersonCameraHeight(this.walkMode, this);
            this.camera.updateMatrixWorld?.(true);
        }
        this.spatialPlayerYaw = this.flatlandPlayerYaw;
        this.viewMode = 'spatial';
        syncSceneBackgroundPresentation(this);
        this._setNavigationCamera(this.camera, 'flatland-exit');
        if (this.cameraMode === 'third') this._syncThirdPersonCamera?.();
        this.velocity?.set?.(0, 0, 0);
        return true;
    },

    _scheduleFlatlandViewHeightPersist() {
        const ctx = this.grid?.ctx;
        if (this._flatlandViewPersistTimer) {
            if (ctx?.clearTimer) ctx.clearTimer(this._flatlandViewPersistTimer);
            else clearTimeout(this._flatlandViewPersistTimer);
        }
        const persist = () => {
            this._flatlandViewPersistTimer = null;
            this.grid.modules.get('core.storage')?.api?.setUserSetting?.(
                'flatlandViewHeight',
                normalizeFlatlandViewHeight(this.flatlandViewHeight)
            );
        };
        this._flatlandViewPersistTimer = ctx?.setTimeout
            ? ctx.setTimeout(persist, 160)
            : setTimeout(persist, 160);
    },

    /** World units covered by one screen pixel at the current Flatland zoom. */
    _flatlandUnitsPerPixel(viewHeight = this.flatlandViewHeight) {
        const height = Number(globalThis.window?.innerHeight) || 1;
        return normalizeFlatlandViewHeight(viewHeight) / height;
    },

    /**
     * Whiteboard zoom: the world point under the cursor stays under it, so the
     * anchor slides toward the cursor on zoom-in and away on zoom-out. Without
     * a usable cursor position this is the plain zoom around the anchor.
     */
    _zoomFlatlandAt(viewHeight, clientX, clientY) {
        const before = normalizeFlatlandViewHeight(this.flatlandViewHeight);
        const after = normalizeFlatlandViewHeight(viewHeight, before);
        const position = this.flatlandPlayerPosition;
        // An authored camera or XR session owns the view while the navigation
        // rig is parked; the wheel reaches here directly, not through
        // handleInput's guard, so the anchor must not slide behind it.
        const parked = this.cameraDirector?.isNavigationSuspended?.() === true
            || this.renderer?.xr?.isPresenting === true;
        if (after !== before && position && !parked
            && Number.isFinite(clientX) && Number.isFinite(clientY)) {
            const width = Number(globalThis.window?.innerWidth) || 1;
            const height = Number(globalThis.window?.innerHeight) || 1;
            const shift = this._flatlandUnitsPerPixel(before)
                - this._flatlandUnitsPerPixel(after);
            const right = this._flatlandRight || new THREE.Vector3(1, 0, 0);
            const forward = this._flatlandForward || new THREE.Vector3(0, 0, -1);
            position.addScaledVector(right, (clientX - width / 2) * shift);
            position.addScaledVector(forward, -(clientY - height / 2) * shift);
            this._groundFlatlandPlayer();
        }
        return this.api.setFlatlandViewHeight(after, { persist: false });
    },

    _setFlatlandPanCursor(active) {
        const canvas = this.renderer?.domElement;
        if (!canvas?.style) return;
        if (active) {
            if (this._flatlandPanCursor === undefined) {
                this._flatlandPanCursor = canvas.style.cursor || '';
            }
            canvas.style.cursor = 'grabbing';
        } else if (this._flatlandPanCursor !== undefined) {
            if (canvas.style.cursor === 'grabbing') canvas.style.cursor = this._flatlandPanCursor;
            this._flatlandPanCursor = undefined;
        }
    },

    _queueFlatlandPan(dx, dy) {
        if (this.viewMode !== 'flatland') return false;
        this.flatlandPanDelta ||= { x: 0, y: 0 };
        this.flatlandPanDelta.x += dx;
        this.flatlandPanDelta.y += dy;
        this._setFlatlandPanCursor?.(true);
        return true;
    },

    _endFlatlandPan({ keepMiddle = false } = {}) {
        if (!keepMiddle) this.middlePanDown = false;
        if (this.middlePanDown) return;
        this._setFlatlandPanCursor?.(false);
    },

    _handleFlatlandInput(input, deltaTime) {
        if (!input || !this.flatlandPlayerPosition) return false;
        const keys = input.getKeys?.() || {};
        const movement = composeMovementInput({
            moveAxis: input.getMoveAxis?.() || null,
            keyboardAxis: input.getKeyboardMoveAxis?.() || null,
            keys,
            allowVertical: false
        });
        const forward = this._flatlandForward || new THREE.Vector3(0, 0, -1);
        const right = this._flatlandRight || new THREE.Vector3(1, 0, 0);
        const wish = new THREE.Vector3()
            .addScaledVector(forward, movement.y)
            .addScaledVector(right, movement.x);
        if (wish.lengthSq() > 1e-12) {
            this.flatlandPlayerYaw = flatlandYawFromMotion(
                wish.x,
                wish.z,
                this.flatlandPlayerYaw
            );
        }
        const settings = getSceneMovementSettings(this);
        const targetSpeed = keys.sprint ? settings.sprintSpeed : settings.movementSpeed;
        wish.multiplyScalar(targetSpeed);
        const smoothing = 1 - Math.exp(-settings.movementAcceleration * deltaTime);
        this.velocity.lerp(wish, smoothing);
        this.velocity.y = 0;
        if (wish.lengthSq() === 0 && this.velocity.lengthSq() < 0.0004) {
            this.velocity.set(0, 0, 0);
        }
        this.flatlandPlayerPosition.addScaledVector(this.velocity, deltaTime);
        // Dragging the canvas moves it with the cursor: the anchor travels the
        // opposite way by exactly the dragged distance at the current zoom.
        const pan = this.flatlandPanDelta || (this.flatlandPanDelta = { x: 0, y: 0 });
        // Touch has no wheel or middle button: a finger drag and a two-finger
        // pinch arrive here as the same pan pixels and a zoom factor.
        const touchGesture = input.consumeCanvasGesture?.() || null;
        if (touchGesture) {
            pan.x += touchGesture.panX;
            pan.y += touchGesture.panY;
        }
        if (pan.x !== 0 || pan.y !== 0) {
            const scale = this._flatlandUnitsPerPixel();
            this.flatlandPlayerPosition
                .addScaledVector(right, -pan.x * scale)
                .addScaledVector(forward, pan.y * scale);
            pan.x = pan.y = 0;
        }
        if (touchGesture && touchGesture.scale !== 1) {
            this._zoomFlatlandAt?.(
                this.flatlandViewHeight * touchGesture.scale,
                touchGesture.centerX,
                touchGesture.centerY
            );
            this._scheduleFlatlandViewHeightPersist?.();
        }
        this._groundFlatlandPlayer();
        input.getMouseDelta?.();
        this.freeLookDelta.x = 0;
        this.freeLookDelta.y = 0;
        this._syncFlatlandCamera();
        return true;
    },

    _thirdPersonOffsetQuaternion() {
        const offset = this.thirdPersonRotationOffset
            || DEFAULT_THIRD_PERSON_ROTATION_OFFSET;
        const euler = this._thirdPersonOffsetEuler || new THREE.Euler(0, 0, 0, 'YXZ');
        euler.set(
            THREE.MathUtils.degToRad(offset.x),
            THREE.MathUtils.degToRad(offset.y),
            THREE.MathUtils.degToRad(offset.z),
            'YXZ'
        );
        const quaternion = this._thirdPersonOffsetQuaternionValue
            || new THREE.Quaternion();
        return quaternion.setFromEuler(euler);
    },

    _updateTargetingReticleVisibility() {
        if (!this.crosshair) return false;
        if (this.viewMode === 'flatland') {
            this.crosshair.style.display = 'none';
            return false;
        }
        const position = this.thirdPersonPositionOffset
            || DEFAULT_THIRD_PERSON_POSITION_OFFSET;
        const rotation = this.thirdPersonRotationOffset
            || DEFAULT_THIRD_PERSON_ROTATION_OFFSET;
        const hasThirdPersonOffset = THIRD_PERSON_AIM_POSITION_AXES.some(
            (axis) => Number(position[axis]) !== 0
        ) || THIRD_PERSON_AIM_ROTATION_AXES.some(
            (axis) => Number(rotation[axis]) !== 0
        );
        const enabledForCamera = this.cameraMode === 'third'
            ? this.showThirdPersonTargetingReticle !== false && hasThirdPersonOffset
            : this.showTargetingReticle !== false;
        const visible = this.freeLookActive === true && enabledForCamera;
        this.crosshair.style.display = visible ? 'block' : 'none';
        return visible;
    },

    _enterThirdPerson({
        persistDistance = true,
        preserveRotation = false
    } = {}) {
        if (!this.camera) return false;
        this._clearFlightRoll?.();
        const handoffRotation = preserveRotation
            ? this.camera.quaternion.clone()
            : null;
        // Z=0 is the first-person transition origin. An explicit camera-mode
        // toggle still needs to produce a visibly third-person view; wheel
        // pull-back sets a distance above the handoff threshold before it
        // reaches this method and therefore keeps its continuous zoom.
        if (this.thirdPersonPositionOffset?.z <= THIRD_PERSON_FIRST_PERSON_DISTANCE) {
            this.api.setThirdPersonPositionOffset({
                z: DEFAULT_THIRD_PERSON_POSITION_OFFSET.z
            }, { persist: persistDistance });
        }
        const playerPosition = this.camera.position.clone();
        playerPosition.y -= getFirstPersonCameraHeight(this.walkMode, this);

        const inverseOffset = this._thirdPersonOffsetQuaternion().invert();
        this.thirdPersonPlayerPosition = playerPosition;
        this.thirdPersonPlayerQuaternion = this.camera.quaternion.clone()
            .multiply(inverseOffset)
            .normalize();
        this._thirdPersonHandoffQuaternion = handoffRotation;
        this.cameraMode = 'third';
        this._syncThirdPersonCamera();
        return true;
    },

    _exitThirdPerson({ preserveRotation = false } = {}) {
        if (!this.camera) return false;
        const handoffRotation = preserveRotation
            ? this.camera.quaternion.clone()
            : null;
        if (this.thirdPersonPlayerPosition) {
            this.camera.position.copy(this.thirdPersonPlayerPosition);
            this.camera.position.y += getFirstPersonCameraHeight(this.walkMode, this);
        }
        if (handoffRotation) {
            this.camera.quaternion.copy(handoffRotation);
        } else if (this.thirdPersonPlayerQuaternion) {
            this.camera.quaternion.copy(this.thirdPersonPlayerQuaternion)
                .multiply(this._thirdPersonOffsetQuaternion())
                .normalize();
        }
        this.cameraMode = 'first';
        // An orbit authored past vertical would otherwise arrive upside down,
        // where the first-person pitch limit has no way back out.
        this._levelFlippedFirstPersonPose?.();
        this.thirdPersonPlayerPosition = null;
        this.thirdPersonPlayerQuaternion = null;
        this._thirdPersonSyncedCameraPosition = null;
        this._thirdPersonSyncedCameraQuaternion = null;
        this._thirdPersonHandoffQuaternion = null;
        this.camera.updateMatrixWorld?.(true);
        return true;
    },

    _syncThirdPersonCamera() {
        if (this.cameraMode !== 'third' || !this.camera
            || !this.thirdPersonPlayerPosition || !this.thirdPersonPlayerQuaternion) {
            return false;
        }
        const offset = this.thirdPersonPositionOffset
            || DEFAULT_THIRD_PERSON_POSITION_OFFSET;
        // Orbit the side/distance offset with the full view rotation so pitch
        // moves the camera over/under the authored orbit center instead of
        // rotating in place. The explicit Y offset moves that center in
        // world-up and carries the camera with it. Walk Mode may change the
        // first-person eye height, but it must not move the avatar root or
        // detach a third-person orbit from the visible body.
        const cameraOriginHeight = getAvatarOrbitOriginHeight(this);
        const firstPersonOriginHeight = getFirstPersonCameraHeight(this.walkMode, this);
        const cameraOffset = (this._thirdPersonCameraOffset || new THREE.Vector3())
            .set(offset.x, 0, offset.z)
            .applyQuaternion(this.thirdPersonPlayerQuaternion);
        cameraOffset.y += cameraOriginHeight + getAvatarCameraHeightOffset(this);

        // Presence, movement, and physics retain the grounded body root, while
        // the camera looks around the mode's stable viewing origin above it.
        // Never read discGroup.position here: its cosmetic hover bob must not
        // make the camera bob with it.
        const orbitTarget = (this._thirdPersonOrbitTarget || new THREE.Vector3())
            .copy(this.thirdPersonPlayerPosition);
        orbitTarget.y += cameraOriginHeight + getAvatarCameraHeightOffset(this);
        const thirdPersonCameraPosition = (
            this._thirdPersonCameraPosition || new THREE.Vector3()
        ).copy(this.thirdPersonPlayerPosition).add(cameraOffset);

        // Wheel transitions blend only the camera position. The quaternion at
        // the start of a first/third-person handoff is held exactly, avoiding
        // an unwanted tilt or turn while the rig moves into or out of center.
        // FOV is intentionally untouched in both modes.
        const thirdPersonBlend = this._getCameraModeTransitionBlend?.() ?? 1;
        if (thirdPersonBlend < 1) {
            const firstPersonOffset = (this._thirdPersonFirstPersonOffset
                || new THREE.Vector3()).set(
                0,
                firstPersonOriginHeight,
                0
            );
            cameraOffset.lerp(firstPersonOffset, 1 - thirdPersonBlend);
        }
        this.camera.position.copy(this.thirdPersonPlayerPosition).add(cameraOffset);
        // Clamp the blended view only. Keep the full orbit for aim and zoom,
        // and record the resolved position below so it never looks like a teleport.
        if (this.thirdPersonCameraCollision !== false) {
            constrainThirdPersonCamera(this, orbitTarget);
        }
        const authoredRotation = this._thirdPersonOffsetQuaternion();
        const centeredQuaternion = (
            this._thirdPersonCenteredQuaternion || new THREE.Quaternion()
        ).setFromRotationMatrix(
            (this._thirdPersonLookAtMatrix || new THREE.Matrix4()).lookAt(
                thirdPersonCameraPosition,
                orbitTarget,
                this.camera.up
            )
        ).multiply(authoredRotation).normalize();
        const lockedRotation = this._cameraModeTransition?.quaternion
            || this._thirdPersonHandoffQuaternion;
        this.camera.quaternion.copy(lockedRotation || centeredQuaternion);
        this.camera.updateMatrixWorld?.(true);
        if (!this._thirdPersonSyncedCameraPosition) {
            this._thirdPersonSyncedCameraPosition = new THREE.Vector3();
        }
        if (!this._thirdPersonSyncedCameraQuaternion) {
            this._thirdPersonSyncedCameraQuaternion = new THREE.Quaternion();
        }
        this._thirdPersonSyncedCameraPosition.copy(this.camera.position);
        this._thirdPersonSyncedCameraQuaternion.copy(this.camera.quaternion);
        return true;
    },

    _getCameraModeTransitionBlend() {
        const transition = this._cameraModeTransition;
        if (!transition) return this.cameraMode === 'third' ? 1 : 0;
        const progress = THREE.MathUtils.clamp(
            transition.elapsed / transition.duration,
            0,
            1
        );
        const eased = progress * progress * (3 - 2 * progress);
        return THREE.MathUtils.lerp(transition.fromBlend, transition.toBlend, eased);
    },

    _beginCameraModeTransition(mode) {
        if (mode !== 'first' && mode !== 'third') return false;
        const fromBlend = this._getCameraModeTransitionBlend();
        const toBlend = mode === 'third' ? 1 : 0;

        if (mode === 'third' && this.cameraMode !== 'third') {
            this.api.setCameraMode('third');
        } else if (mode === 'first' && this.cameraMode !== 'third') {
            return false;
        }

        // Entering third person removes the flight bank. Capture the preserved
        // view after that handoff so neither direction restores the old bank.
        const quaternion = this.camera?.quaternion?.clone?.() || null;
        if (quaternion) this._thirdPersonHandoffQuaternion = quaternion.clone();

        this._cameraModeTransition = {
            mode,
            elapsed: 0,
            duration: CAMERA_MODE_TRANSITION_DURATION,
            fromBlend,
            toBlend,
            quaternion
        };
        this._syncThirdPersonCamera();
        return true;
    },

    _updateCameraModeTransition(deltaTime) {
        const transition = this._cameraModeTransition;
        if (!transition) return false;
        transition.elapsed = Math.min(
            transition.duration,
            transition.elapsed + Math.max(0, Number(deltaTime) || 0)
        );
        this._syncThirdPersonCamera();
        if (transition.elapsed < transition.duration) return true;

        const targetMode = transition.mode;
        this._cameraModeTransition = null;
        if (targetMode === 'first') {
            // Exit while the last rendered transition quaternion is still on
            // the camera. Persisting Z=0 first would briefly sync a
            // zero-length look-at rig and could replace the user's facing
            // direction when look input cleared the handoff quaternion.
            this.api.setCameraMode('first');
            // Zero is a valid stored distance. It gives the reverse wheel
            // gesture a continuous first-person origin when it pulls back
            // into third person again.
            this.api.setThirdPersonPositionOffset({ z: 0 });
        } else {
            this._syncThirdPersonCamera();
        }
        return true;
    },

    _captureThirdPersonViewRotation() {
        if (this.cameraMode !== 'third' || !this.camera) return false;
        this.thirdPersonPlayerQuaternion = this.camera.quaternion.clone()
            .multiply(this._thirdPersonOffsetQuaternion().invert())
            .normalize();
        this._thirdPersonHandoffQuaternion = null;
        return true;
    },

    _rotateThirdPersonOrbitOnWorldY(angle) {
        if (this.cameraMode !== 'third' || !this.thirdPersonPlayerQuaternion) return false;
        this._thirdPersonHandoffQuaternion = null;
        const inputRotation = this._thirdPersonInputQuaternion || new THREE.Quaternion();
        inputRotation.setFromAxisAngle(
            this._thirdPersonWorldUp || new THREE.Vector3(0, 1, 0),
            angle
        );
        this.thirdPersonPlayerQuaternion.premultiply(inputRotation).normalize();
        return true;
    },

    _rotateThirdPersonOrbitOnLocalX(angle) {
        if (this.cameraMode !== 'third' || !this.thirdPersonPlayerQuaternion) return false;
        this._thirdPersonHandoffQuaternion = null;
        // Keep the orbit just shy of its poles. Crossing straight up/down
        // turns the camera's local axes over, which makes subsequent mouse
        // movement feel inverted. Clamp the applied delta so input toward a
        // pole simply stops there while input away from it remains immediate.
        const viewDirection = (
            this._thirdPersonViewDirection || new THREE.Vector3()
        ).set(0, 0, -1).applyQuaternion(this.thirdPersonPlayerQuaternion);
        const currentPitch = Math.asin(THREE.MathUtils.clamp(
            viewDirection.y,
            -1,
            1
        ));
        const nextPitch = THREE.MathUtils.clamp(
            currentPitch + angle,
            -MAX_LOOK_PITCH,
            MAX_LOOK_PITCH
        );
        const clampedAngle = nextPitch - currentPitch;
        if (Math.abs(clampedAngle) <= Number.EPSILON) return true;
        const inputRotation = this._thirdPersonInputQuaternion || new THREE.Quaternion();
        inputRotation.setFromAxisAngle(
            this._thirdPersonLocalX || new THREE.Vector3(1, 0, 0),
            clampedAngle
        );
        this.thirdPersonPlayerQuaternion.multiply(inputRotation).normalize();
        return true;
    },

    _clearFlightRoll({ viewReplaced = false } = {}) {
        if (!viewReplaced && this._flightRoll) this.camera.rotateZ(-this._flightRoll);
        this._flightRoll = 0;
        this._rollReset = null;
        this._rollChord = false;
    },

    _updateFlightRoll(controls, dt) {
        const left = controls?.rollLeft;
        const right = controls?.rollRight;
        // Releasing a chord one key at a time must not restart the roll.
        if (!left && !right) this._rollChord = false;
        if (left && right) this._rollChord = true;
        const previous = this._flightRoll || 0;
        if ((left || right) && !this._rollChord) {
            this._rollReset = null;
            const angle = (left ? 1 : -1) * Math.PI * dt;
            this.camera.rotateZ(angle);
            this._flightRoll = Math.atan2(Math.sin(previous + angle), Math.cos(previous + angle));
        } else if (previous && (!controls || this._rollChord || this._rollReset)) {
            // Ease along the shortest arc. Apply only the change in bank so
            // mouse look remains live and an authored tilt is left intact.
            this._rollReset ??= { start: previous, elapsed: 0 };
            const reset = this._rollReset;
            reset.elapsed += dt;
            const t = Math.min(1, reset.elapsed / 0.45);
            this._flightRoll = reset.start * (1 - t * t * (3 - 2 * t));
            this.camera.rotateZ(this._flightRoll - previous);
            if (t === 1) this._rollReset = null;
        }
    },

    _levelFlippedFirstPersonPose() {
        if (!this.camera) return false;
        // A rotation offset beyond 90° hands first person a camera that is
        // already past vertical, which 'YXZ' reports as an ordinary pitch
        // carrying a rolled-over frame. The pitch clamp would then hold that
        // frame forever, so level it: roll does not steer the view, and
        // dropping it recovers an upright camera facing the same direction.
        // A mild authored tilt stays exactly as authored.
        const orientation = (this._firstPersonOrientation || new THREE.Euler())
            .setFromQuaternion(this.camera.quaternion, 'YXZ');
        if (Math.abs(orientation.z) <= Math.PI / 2) return false;
        orientation.z = 0;
        this.camera.quaternion.setFromEuler(orientation);
        return true;
    },

    _rotateFirstPersonPitch(angle) {
        if (!this.camera) return false;
        if (!this._flightRoll) this._levelFlippedFirstPersonPose();
        // Same pole lock the third-person orbit applies, from the mode that
        // pitches in place: read yaw/pitch/roll in look order, clamp only the
        // pitch, and rebuild. Rotating on the camera's local X instead would
        // sail past vertical, flip the view upside down, and invert every
        // later look input. Yaw and any authored tilt are preserved exactly.
        const orientation = (this._firstPersonOrientation || new THREE.Euler())
            .setFromQuaternion(this.camera.quaternion, 'YXZ');
        const pitch = THREE.MathUtils.clamp(
            orientation.x + angle,
            -MAX_LOOK_PITCH,
            MAX_LOOK_PITCH
        );
        if (Math.abs(pitch - orientation.x) <= Number.EPSILON) return true;
        orientation.x = pitch;
        this.camera.quaternion.setFromEuler(orientation);
        return true;
    },

    _reconcileExternalThirdPersonCameraChange() {
        if (this.cameraMode !== 'third' || !this.camera
            || !this.thirdPersonPlayerPosition || !this.thirdPersonPlayerQuaternion
            || !this._thirdPersonSyncedCameraPosition
            || !this._thirdPersonSyncedCameraQuaternion) return false;

        const positionChanged = this.camera.position.distanceToSquared(
            this._thirdPersonSyncedCameraPosition
        ) > 1e-10;
        const rotationChanged = 1 - Math.abs(this.camera.quaternion.dot(
            this._thirdPersonSyncedCameraQuaternion
        )) > 1e-10;
        if (!positionChanged && !rotationChanged) return false;

        // Existing navigation/component APIs historically write directly to
        // scene.camera. Treat such a write as a player teleport/view change,
        // then reapply the configured third-person camera offset.
        if (positionChanged) {
            this.thirdPersonPlayerPosition.copy(this.camera.position);
            if (this.walkMode) {
                this.thirdPersonPlayerPosition.y -= getFirstPersonCameraHeight(true, this);
            }
        }
        if (rotationChanged) this._captureThirdPersonViewRotation();
        this._syncThirdPersonCamera();
        return true;
    },

    _getMovementPosition() {
        if (this.cameraMode === 'third' && this.thirdPersonPlayerPosition) {
            return this.thirdPersonPlayerPosition;
        }
        return this.camera?.position || null;
    },

    _emitThirdPersonOffsetsChanged() {
        this.grid.modules.emit('camera:third-person-offsets-changed', {
            position: { ...this.thirdPersonPositionOffset },
            rotation: { ...this.thirdPersonRotationOffset }
        });
    },

    _persistAvatarCameraHeight() {
        this.avatarCameraHeightOffsets ||= {};
        const key = this.avatarCameraKey || 'disc';
        this.avatarCameraHeightOffsets[key] = this.thirdPersonPositionOffset.y;
        const snapshot = { ...this.avatarCameraHeightOffsets };
        const saved = this.grid.modules.get('core.storage')?.api?.setUserSetting?.('avatarCameraHeightOffsets', snapshot);
        Promise.resolve(saved).catch(() => console.warn('[Camera] Avatar camera height could not be saved'));
    },

    _restoreAvatarCameraHeight(profile) {
        const key = avatarCameraHeightKey(profile?.avatarModel);
        const scale = normalizeAvatarModel(profile?.avatarModel).scale;
        if (key === this.avatarCameraKey && scale === (this.avatarCameraScale ?? 1)) return false;
        const oldHeight = getFirstPersonCameraHeight(this.walkMode, this);
        this._persistAvatarCameraHeight();
        this.avatarCameraKey = key;
        this.avatarCameraScale = scale;
        this.thirdPersonPositionOffset.y = this.avatarCameraHeightOffsets[key] ?? 0;
        if (this.cameraMode === 'first' && this.camera) {
            this.camera.position.y += getFirstPersonCameraHeight(this.walkMode, this) - oldHeight;
            this.camera.updateMatrixWorld?.(true);
        }
        if (this.cameraMode === 'third') this._syncThirdPersonCamera();
        this._emitThirdPersonOffsetsChanged();
        return true;
    },

    _bindAvatarCameraProfile() {
        const api = this.grid.modules.get('core.users')?.api;
        if (!api?.on || api === this._avatarCameraUsersApi) return;
        this._unbindAvatarCameraProfile();
        this._avatarCameraUsersApi = api;
        api.on('profile-updated', this._avatarProfileUpdatedHandler);
        this._restoreAvatarCameraHeight(api.getCurrentUser?.());
    },

    _unbindAvatarCameraProfile() {
        this._avatarCameraUsersApi?.off?.('profile-updated', this._avatarProfileUpdatedHandler);
        this._avatarCameraUsersApi = null;
    },

    _scheduleThirdPersonPositionOffsetPersist() {
        const ctx = this.grid?.ctx;
        if (this._thirdPersonOffsetPersistTimer) {
            if (ctx?.clearTimer) ctx.clearTimer(this._thirdPersonOffsetPersistTimer);
            else clearTimeout(this._thirdPersonOffsetPersistTimer);
        }
        const persist = () => {
            this._thirdPersonOffsetPersistTimer = null;
            this._persistAvatarCameraHeight?.();
            this.grid.modules.get('core.storage')?.api?.setUserSetting?.(
                'thirdPersonPositionOffset',
                { ...this.thirdPersonPositionOffset }
            );
        };
        this._thirdPersonOffsetPersistTimer = ctx?.setTimeout
            ? ctx.setTimeout(persist, 160)
            : setTimeout(persist, 160);
    },

    // An object held over the canvas owns the wheel event, but there is no
    // distance to change in an overhead view: zoom under the cursor instead.
    zoomCanvasDuringCarry(event) {
        const delta = wheelPixels(event);
        return delta !== 0 && wheelZoomFlatland(this, delta, event.clientX, event.clientY);
    },

    onCanvasWheel(event) {
        if (event?.defaultPrevented) return false;
        if (this.grid.modules.get('core.ui')?.worldInteractions?.dragState) return false;

        const delta = wheelPixels(event);
        if (delta === 0) return false;
        if (this.viewMode === 'flatland') {
            event.preventDefault?.();
            return wheelZoomFlatland(this, delta, event.clientX, event.clientY);
        }
        const next = { ...this.thirdPersonPositionOffset };
        if (event.ctrlKey) {
            if (this.cameraMode !== 'third') return false;
            // Wheel-up raises the camera; wheel-down lowers it.
            next.y -= delta * THIRD_PERSON_WHEEL_OFFSET_SCALE;
            const now = globalThis.performance?.now?.() ?? Date.now();
            this._thirdPersonVerticalWheelUntil = now + 200;
            if (this.velocity) this.velocity.y = 0;
        } else {
            if (this.cameraMode === 'first') {
                // A pull-back gesture starts at the first-person origin and
                // crosses the handoff boundary into a visible third-person
                // distance. Wheel-in while already first person is a no-op.
                if (delta <= 0) return false;
                next.z = THIRD_PERSON_FIRST_PERSON_DISTANCE
                    + delta * THIRD_PERSON_WHEEL_OFFSET_SCALE;
                this.api.setThirdPersonPositionOffset(next, { persist: false });
                this._beginCameraModeTransition('third');
                event.preventDefault?.();
                this._scheduleThirdPersonPositionOffsetPersist();
                return true;
            }

            // Wheel-up moves toward the avatar; wheel-down pulls back. At the
            // handoff boundary, finish the remaining distance as a smooth rig
            // blend and then enter first person with a stored Z of zero.
            const requestedDistance = next.z
                + delta * THIRD_PERSON_WHEEL_OFFSET_SCALE;
            if (requestedDistance <= THIRD_PERSON_FIRST_PERSON_DISTANCE + 1e-9) {
                next.z = THIRD_PERSON_FIRST_PERSON_DISTANCE;
                if (this._cameraModeTransition?.mode !== 'first') {
                    this._beginCameraModeTransition('first');
                }
            } else {
                next.z = requestedDistance;
                if (this._cameraModeTransition?.mode === 'first') {
                    this._beginCameraModeTransition('third');
                }
            }
        }

        event.preventDefault?.();
        this.api.setThirdPersonPositionOffset(next, { persist: false });
        this._scheduleThirdPersonPositionOffsetPersist();
        return true;
    },

    onWindowResize() {
        if (!this.camera || !this.renderer) return;
        this.camera.aspect = window.innerWidth / window.innerHeight;
        this.camera.updateProjectionMatrix();
        updateFlatlandCameraProjection(
            this.flatlandCamera,
            this.flatlandViewHeight,
            window.innerWidth / window.innerHeight
        );
        this.renderQualityManager?.setDevicePixelRatio?.(window.devicePixelRatio);
        this._applyRenderQuality('resize', { resize: true });
    },

    // The default WebGL buffer is discarded after presentation. Read just
    // one pixel after the next main render, including textures and effects.
    _sampleSceneColor(x, y, receive) {
        const sample = () => {
            const rect = this.renderer.domElement.getBoundingClientRect();
            const gl = this.renderer.getContext();
            if (!rect.width || !rect.height || gl.isContextLost()) return;
            const px = Math.floor((x - rect.left) * gl.drawingBufferWidth / rect.width);
            const py = Math.floor((y - rect.top) * gl.drawingBufferHeight / rect.height);
            if (px < 0 || py < 0 || px >= gl.drawingBufferWidth || py >= gl.drawingBufferHeight) return;
            const pixel = new Uint8Array(4);
            gl.readPixels(px, gl.drawingBufferHeight - 1 - py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
            if (pixel[3]) receive('#' + Array.from(pixel.subarray(0,3), c => c.toString(16).padStart(2,'0')).join(''));
        };
        this._pendingColorSample = sample;
        return () => {
            if (this._pendingColorSample === sample) this._pendingColorSample = null;
        };
    },

    onUpdate(deltaTime) {
        this._syncBrowserCameraDrag();
        // Flatland's billboard matrices live only between the final render
        // seam and this next simulation tick. Restore canonical/component
        // matrices before any module can read or advance shared world state.
        this.flatlandPresentationManager?.restoreAll?.();
        this.cameraDirector?.update?.(deltaTime);
        this._updateCameraModeTransition?.(deltaTime);
        this.handleInput(deltaTime);
    },

    onPostUpdate(deltaTime) {
        const adaptiveChanged = this.renderQualityManager?.sampleFrame?.(deltaTime, {
            suspended: document.visibilityState === 'hidden'
                || this.renderer?.xr?.isPresenting === true
        }) === true;
        if (adaptiveChanged) this._applyRenderQuality('adaptive');
        this.api.renderFrame(deltaTime);
    },

    updateHover({ force = false } = {}) {
        const interactionCamera = this.renderCamera || this.navigationCamera || this.camera;
        if ((!this._hoverDirty && !force) || !interactionCamera) return;
        this._hoverDirty = false;

        let entityId = null;
        const onCanvas = this.freeLookActive || (this._hoverOnCanvas && (!force
            || !document.elementFromPoint
            || document.elementFromPoint(this._hoverX, this._hoverY) === this.renderer.domElement));
        if (onCanvas) {
            // Free look hides the cursor and aims through the crosshair.
            if (this.freeLookActive) {
                this.mouse.set(0, 0);
            } else {
                this.mouse.x = (this._hoverX / window.innerWidth) * 2 - 1;
                this.mouse.y = -(this._hoverY / window.innerHeight) * 2 + 1;
            }
            setLayerAwareRaycasterFromCamera(this.raycaster, this.mouse, interactionCamera);

            // Unlike clicks, hover also hits name-tag sprites so mousing
            // over a label reveals its full text.
            const hoverables = [];
            this.scene.traverseVisible((object) => {
                if ((object.isMesh || object.isSprite) && object.userData.entityId) {
                    hoverables.push(object);
                }
            });

            const intersects = this._sortFlatlandIntersections(this.raycaster.intersectObjects(hoverables, false));
            entityId = preferredEntityHit(intersects)?.object.userData.entityId || null;
        }

        if (entityId === this.hoveredEntityId) return;
        if (this.hoveredEntityId) {
            this.grid.modules.emit('entity:hoverend', { entityId: this.hoveredEntityId });
        }
        this.hoveredEntityId = entityId;
        if (entityId) {
            this.grid.modules.emit('entity:hoverstart', { entityId });
        }
    },

    _sortFlatlandIntersections(hits) {
        return isFlatlandObjectPresentationActive(this)
            ? this.flatlandPresentationManager?.depth?.sortIntersections(hits) || hits
            : hits;
    },

    _getWalkPhysicsApi() {
        return this.grid?.modules?.get?.('core.physics')?.api || null;
    },

    _walkPhysicsProxyId(ownerToken) {
        if (!(this._walkPhysicsColliderIds instanceof Map)) {
            this._walkPhysicsColliderIds = new Map();
        }
        let id = this._walkPhysicsColliderIds.get(ownerToken);
        if (id) return id;
        this._walkPhysicsColliderSequence = Math.max(
            0,
            Number(this._walkPhysicsColliderSequence) || 0
        ) + 1;
        id = `core.scene:walk-collider:${this._walkPhysicsColliderSequence}`;
        this._walkPhysicsColliderIds.set(ownerToken, id);
        return id;
    },

    _writeWalkPhysicsCollider(api, ownerToken, collider) {
        if (!api?.registerProxy || !api?.updateProxy || !api?.unregisterProxy) return false;
        const id = this._walkPhysicsProxyId(ownerToken);
        const descriptor = walkColliderPhysicsDescriptor(collider, id);
        if (!descriptor) {
            if (this._walkPhysicsRegisteredProxyIds?.delete?.(id)) {
                api.unregisterProxy(this._walkPhysicsOwnerToken, id);
            }
            return true;
        }
        if (this._walkPhysicsRegisteredProxyIds?.has?.(id)) {
            if (api.updateProxy(this._walkPhysicsOwnerToken, id, descriptor)) return true;
            this._walkPhysicsRegisteredProxyIds.delete(id);
        }
        api.registerProxy(this._walkPhysicsOwnerToken, descriptor);
        this._walkPhysicsRegisteredProxyIds?.add?.(id);
        return true;
    },

    _rebindWalkPhysicsBridge(api, token = api?.getRegistryToken?.() || api) {
        if (!api || !token || !this._walkPhysicsOwnerToken) return false;
        const previousApi = this._walkPhysicsApi;
        if (previousApi && previousApi !== api) {
            for (const id of this._walkPhysicsRegisteredProxyIds || []) {
                try { previousApi.unregisterProxy?.(this._walkPhysicsOwnerToken, id); } catch { /* stale API */ }
            }
        }
        this._walkPhysicsApi = api;
        this._walkPhysicsRegistryToken = token;
        this._walkPhysicsRegisteredProxyIds = new Set();
        try {
            for (const [ownerToken, collider] of this.walkColliders || []) {
                this._writeWalkPhysicsCollider(api, ownerToken, collider);
            }
            return true;
        } catch (error) {
            for (const id of this._walkPhysicsRegisteredProxyIds || []) {
                try { api.unregisterProxy?.(this._walkPhysicsOwnerToken, id); } catch { /* best-effort rollback */ }
            }
            this._walkPhysicsRegisteredProxyIds.clear();
            this._walkPhysicsApi = null;
            this._walkPhysicsRegistryToken = null;
            console.warn('[Scene] Could not mirror Walk Mode colliders into core.physics:', error);
            return false;
        }
    },

    _ensureWalkPhysicsBridge() {
        const api = this._getWalkPhysicsApi();
        const token = api?.getRegistryToken?.() || api || null;
        if (!api?.registerProxy || !api?.createController || !token) return null;
        if (api !== this._walkPhysicsApi || token !== this._walkPhysicsRegistryToken) {
            // A controller without the mirrored legacy colliders would let
            // Walk Mode pass through geometry that the fallback resolver still
            // considers solid. Keep the old resolver authoritative until the
            // whole bridge has been recreated successfully.
            if (!this._rebindWalkPhysicsBridge(api, token)) return null;
        }
        return api;
    },

    _syncWalkPhysicsCollider(ownerToken, collider) {
        const api = this._ensureWalkPhysicsBridge();
        if (!api) return false;
        try {
            return this._writeWalkPhysicsCollider(api, ownerToken, collider);
        } catch (error) {
            console.warn('[Scene] Could not update a Walk Mode physics proxy:', error);
            return false;
        }
    },

    _unregisterWalkPhysicsCollider(ownerToken) {
        const id = this._walkPhysicsColliderIds?.get?.(ownerToken);
        if (!id) return false;
        const api = this._getWalkPhysicsApi() || this._walkPhysicsApi;
        let removed = false;
        if (this._walkPhysicsRegisteredProxyIds?.delete?.(id)) {
            try {
                removed = api?.unregisterProxy?.(this._walkPhysicsOwnerToken, id) === true;
            } catch { /* physics may be between generations */ }
        }
        this._walkPhysicsColliderIds.delete(ownerToken);
        return removed;
    },

    _walkPhysicsCenter(position) {
        const cameraHeight = getFirstPersonCameraHeight(true, this);
        const feetY = Number(position?.y) - (this.cameraMode === 'third'
            ? 0
            : cameraHeight);
        return {
            x: Number(position?.x) || 0,
            y: (Number.isFinite(feetY) ? feetY : 0)
                + walkBodyHeight(this) / 2,
            z: Number(position?.z) || 0
        };
    },

    _ensureWalkPhysicsController(position) {
        const api = this._ensureWalkPhysicsBridge();
        if (!api?.createController || !api?.getControllerState || !position) return null;
        if (api === this._walkPhysicsControllerApi
            && api.getControllerState(
                this._walkPhysicsControllerOwnerToken,
                this._walkPhysicsControllerId)) {
            return api;
        }
        if (this._walkPhysicsControllerApi && this._walkPhysicsControllerApi !== api) {
            try {
                this._walkPhysicsControllerApi.removeController?.(
                    this._walkPhysicsControllerOwnerToken,
                    this._walkPhysicsControllerId
                );
            } catch { /* stale API */ }
        }
        try {
            api.createController(this._walkPhysicsControllerOwnerToken, {
                id: this._walkPhysicsControllerId,
                position: this._walkPhysicsCenter(position),
                radius: WALK_PLAYER_RADIUS,
                halfHeight: walkBodyHeight(this) / 2 - WALK_PLAYER_RADIUS,
                skinWidth: 0.02,
                stepHeight: WALK_STEP_HEIGHT,
                groundSnap: 0.2,
                maxSlopeAngle: 50,
                maxSlideIterations: 6,
                layers: 1,
                mask: 0xffff,
                metadata: { spatialKind: 'local-walk-controller' }
            });
            this._walkPhysicsControllerApi = api;
            return api;
        } catch (error) {
            console.warn('[Scene] Could not create the Walk Mode capsule controller:', error);
            this._walkPhysicsControllerApi = null;
            return null;
        }
    },

    /**
     * Whether the player root could walk in a straight line between two points.
     * Fly mode has no collision, so only Walk mode can refuse.
     */
    canStepTo(from, to) {
        if (!this.walkMode || this.viewMode === 'flatland') return true;
        const height = walkBodyHeight(this);
        const colliders = [...(this.walkColliders?.values?.() || [])];
        const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.z - from.z) / 0.25));
        let feetY = from.y;
        for (let step = 1; step <= steps; step++) {
            const ground = computeWalkRecoveryGroundY({
                x: from.x + (to.x - from.x) * step / steps,
                z: from.z + (to.z - from.z) * step / steps,
                feetY, height, maxRise: WALK_STEP_HEIGHT, maxDrop: WALK_STEP_HEIGHT
            }, colliders, this._gridFloorBounds);
            if (ground === null) return false;
            feetY = ground;
        }
        return true;
    },

    _teleportWalkPhysicsController(position) {
        const api = this._ensureWalkPhysicsController(position);
        if (!api) return false;
        const teleported = api.teleportController?.(
            this._walkPhysicsControllerOwnerToken,
            this._walkPhysicsControllerId,
            this._walkPhysicsCenter(position),
            { resetVelocity: true }
        ) === true;
        if (teleported) {
            api.setControllerVelocity?.(
                this._walkPhysicsControllerOwnerToken,
                this._walkPhysicsControllerId,
                { x: 0, y: this.walkVerticalVelocity || 0, z: 0 }
            );
        }
        return teleported;
    },

    _removeWalkPhysicsController() {
        const current = this._getWalkPhysicsApi();
        const candidates = new Set([
            this._walkPhysicsControllerApi,
            current
        ]);
        let removed = false;
        for (const api of candidates) {
            if (!api) continue;
            try {
                removed = api.removeController?.(
                    this._walkPhysicsControllerOwnerToken,
                    this._walkPhysicsControllerId
                ) === true || removed;
            } catch { /* stale API */ }
        }
        this._walkPhysicsControllerApi = null;
        return removed;
    },

    _destroyWalkPhysicsBridge() {
        this._removeWalkPhysicsController?.();
        const current = this._getWalkPhysicsApi?.();
        const candidates = new Set([this._walkPhysicsApi, current]);
        for (const api of candidates) {
            if (!api) continue;
            for (const id of this._walkPhysicsRegisteredProxyIds || []) {
                try { api.unregisterProxy?.(this._walkPhysicsOwnerToken, id); } catch { /* stale API */ }
            }
        }
        this._walkPhysicsRegisteredProxyIds?.clear?.();
        this._walkPhysicsColliderIds?.clear?.();
        this._walkPhysicsApi = null;
        this._walkPhysicsRegistryToken = null;
        return true;
    },

    _moveWalkWithPhysics(deltaTime, horizontalVelocity = null) {
        const position = this._getMovementPosition?.() || this.camera?.position;
        if (!this.walkMode || !position) return false;
        const api = this._ensureWalkPhysicsController(position);
        if (!api?.moveController) return false;
        const numericDelta = Number(deltaTime);
        const dt = Number.isFinite(numericDelta) && numericDelta > 0
            ? Math.min(numericDelta, WALK_MAX_PHYSICS_DELTA)
            : 0;
        if (dt <= 0) return true;
        if (!this.walkGrounded) this.walkVerticalVelocity -= getSceneMovementSettings(this).gravity * dt;
        else if (this.walkVerticalVelocity < 0) this.walkVerticalVelocity = 0;
        const desired = {
            x: (Number(horizontalVelocity?.x) || 0) * dt,
            y: (Number(this.walkVerticalVelocity) || 0) * dt,
            z: (Number(horizontalVelocity?.z) || 0) * dt
        };
        api.setControllerVelocity?.(
            this._walkPhysicsControllerOwnerToken,
            this._walkPhysicsControllerId,
            {
                x: Number(horizontalVelocity?.x) || 0,
                y: Number(this.walkVerticalVelocity) || 0,
                z: Number(horizontalVelocity?.z) || 0
            }
        );
        let result;
        try {
            result = api.moveController(
                this._walkPhysicsControllerOwnerToken,
                this._walkPhysicsControllerId,
                desired,
                { deltaTime: dt }
            );
        } catch (error) {
            console.warn('[Scene] Walk Mode physics step failed; using the legacy resolver:', error);
            this._removeWalkPhysicsController();
            return false;
        }
        if (!result?.position) return false;
        position.x = Number(result.position.x) || 0;
        position.z = Number(result.position.z) || 0;
        const feetY = (Number(result.position.y) || 0)
            - walkBodyHeight(this) / 2;
        position.y = feetY + (this.cameraMode === 'third'
            ? 0
            : getFirstPersonCameraHeight(true, this));
        const movement = result.movement || {};
        if (Math.abs(desired.x) > WALK_COLLISION_EPSILON
            && Math.abs(Number(movement.x) || 0) + WALK_COLLISION_EPSILON < Math.abs(desired.x)) {
            this.velocity.x = 0;
        }
        if (Math.abs(desired.z) > WALK_COLLISION_EPSILON
            && Math.abs(Number(movement.z) || 0) + WALK_COLLISION_EPSILON < Math.abs(desired.z)) {
            this.velocity.z = 0;
        }
        this.walkGrounded = result.grounded === true;
        this.walkVerticalVelocity = this.walkGrounded
            ? 0
            : finiteWalkNumber(result.velocity?.y, this.walkVerticalVelocity);
        return true;
    },

    handleInput(deltaTime = 0.016) {
        this.walkInputVelocity = null;
        // Get input module
        if (!this.camera) return;
        // WebXR owns the head pose and navigation reference space. Device
        // polling can refill desktop input after XR drained it this frame.
        if (this.renderer?.xr?.isPresenting) return;
        this._reconcileExternalThirdPersonCameraChange?.();
        const input = this.grid.modules.has('core.input')
            ? this.grid.modules.get('core.input')
            : null;
        if (this.cameraDirector?.isNavigationSuspended?.()) {
            // A consented authored camera owns presentation only. Keep the
            // navigation rig parked so releasing the camera restores the exact
            // user pose instead of revealing motion accumulated off-screen.
            input?.getMouseDelta?.();
            input?.consumeCanvasGesture?.();
            if (this.leftCameraDelta) this.leftCameraDelta.x = this.leftCameraDelta.y = 0;
            if (this.flatlandPanDelta) this.flatlandPanDelta.x = this.flatlandPanDelta.y = 0;
            this.velocity?.set?.(0, 0, 0);
            this.freeLookDelta.x = 0;
            this.freeLookDelta.y = 0;
            return;
        }
        this._updateCrouch?.(deltaTime, input?.getKeys?.()?.down === true);
        const cameraDirected = this.cameraDirectedFlight === true
            && !this.walkMode && this.cameraMode === 'first';
        const flight = cameraDirected && this.viewMode !== 'flatland'
            ? input?.getFlightControls?.() : null;
        this._updateFlightRoll?.(flight, deltaTime);
        if (!input) {
            if (this.viewMode === 'flatland') {
                this.velocity?.set?.(0, 0, 0);
                this._syncFlatlandCamera?.();
                return;
            }
            this._updateWalkVertical(deltaTime);
            if (this.cameraMode === 'third') this._syncThirdPersonCamera?.();
            return;
        }

        if (this.viewMode === 'flatland') {
            if (this.leftCameraDelta) this.leftCameraDelta.x = this.leftCameraDelta.y = 0;
            this._handleFlatlandInput(input, deltaTime);
            return;
        }

        const keys = input.getKeys();
        const { sprint, lookUp, lookDown } = keys;
        const { rotateLeft, rotateRight } = flight || keys;

        // Resolve camera steering before movement so this frame uses its
        // current heading. A steering gesture owns facing between samples too.
        const touchCameraSteering = input.isTouchLooking?.() === true;
        const mouseDelta = input.getMouseDelta();
        const turningDisabled = this.avatarCameraKey?.startsWith('vrm:')
            ? this.disableRightDragVrmTurning !== false : this.disableRightDragDiscTurning === true;
        const rightCameraSteering = this.rightDown?.moved === true && !turningDisabled
            && this.grid.modules.get?.('core.ui')?.api?.isRightDragCameraEnabled?.() !== false;
        // Touch has no right mouse button. Its look gesture steers the avatar
        // directly so the joystick follows the view in either movement mode.
        const cameraSteering = rightCameraSteering || touchCameraSteering;
        if (this.leftCameraDelta) {
            mouseDelta.x += this.leftCameraDelta.x;
            mouseDelta.y += this.leftCameraDelta.y;
            this.leftCameraDelta.x = this.leftCameraDelta.y = 0;
        }
        if (mouseDelta.x !== 0 || mouseDelta.y !== 0) {
            const look = applyLookPreferences(mouseDelta, {
                sensitivity: this.lookSensitivity,
                invertY: this.invertLookY,
                device: input.getDeviceLookDelta?.()
            });
            const yaw = -look.x * this.lookSpeed;
            const pitch = -look.y * this.lookSpeed;
            if (!this._rotateThirdPersonOrbitOnWorldY?.(yaw)) {
                this.camera.rotateOnWorldAxis(new THREE.Vector3(0, 1, 0), yaw);
            }
            if (!this._rotateThirdPersonOrbitOnLocalX?.(pitch)) {
                this._rotateFirstPersonPitch(pitch);
            }
        }

        if (cameraSteering) {
            const facing = this.cameraMode === 'third' ? this.thirdPersonPlayerQuaternion : this.camera.quaternion;
            this.spatialPlayerYaw = new THREE.Euler().setFromQuaternion(facing, 'YXZ').y;
        }

        // XR, authored cameras and Flatland have already taken their own paths.
        // In MMO free look, camera yaw can differ from the avatar's heading.
        // Camera-directed flight must take yaw and pitch from the same view.
        const direction = this.camera.getWorldDirection(new THREE.Vector3());
        const viewPitch = cameraDirected
            ? THREE.MathUtils.clamp(Math.atan2(direction.y, Math.hypot(direction.x, direction.z)),
                -MAX_LOOK_PITCH, MAX_LOOK_PITCH)
            : 0;
        if (!cameraDirected && (this.directionalMovement === false || cameraSteering)) {
            const yaw = this.spatialPlayerYaw ?? 0;
            direction.set(-Math.sin(yaw), 0, -Math.cos(yaw));
        } else if (Math.hypot(direction.x, direction.z) < 1e-6) {
            // At the pole, recover yaw from the orientation for level strafing.
            const yaw = new THREE.Euler().setFromQuaternion(this.camera.quaternion, 'YXZ').y;
            direction.set(-Math.sin(yaw), 0, -Math.cos(yaw));
        }

        // A stick reports a full 360° vector and throttle. Keyboard-only state
        // is separate from the booleans mirrored by that stick, so paired input
        // can combine without re-quantizing the analog direction.
        const moveAxis = input.getMoveAxis?.() || null;
        const keyboardAxis = input.getKeyboardMoveAxis?.() || null;
        if (flight && keyboardAxis) keyboardAxis.x = flight.strafe;
        const now = globalThis.performance?.now?.() ?? Date.now();
        const verticalWheelOwnsControl = this.cameraMode === 'third'
            && now < this._thirdPersonVerticalWheelUntil;
        const movement = composeMovementInput({
            moveAxis,
            keyboardAxis,
            keys,
            allowVertical: !this.walkMode,
            allowDown: !verticalWheelOwnsControl
        });

        const projected = projectMovementInput({
            movement,
            forward: direction,
            pitch: viewPitch,
            cameraDirected
        });
        const wish = new THREE.Vector3(projected.x, projected.y, projected.z);

        const settings = getSceneMovementSettings(this);
        const targetSpeed = this.walkMode
            ? this.crouching ? settings.crouchSpeed : sprint ? settings.sprintSpeed : settings.movementSpeed
            : sprint ? settings.flySprintSpeed : settings.flySpeed;
        wish.multiplyScalar(targetSpeed);
        // Keep the held Walk input available for avatar animation even when
        // collision response removes the corresponding physical velocity.
        if (this.walkMode && wish.lengthSq() > 0) this.walkInputVelocity = wish;

        // Smooth the velocity toward the target (frame-rate independent);
        // gives gentle acceleration and a short glide on release.
        const smoothing = 1 - Math.exp(-settings.movementAcceleration * deltaTime);
        this.velocity.lerp(wish, smoothing);
        if (this.walkMode) this.velocity.y = 0;

        // Snap tiny residual drift to zero so we settle cleanly.
        if (wish.lengthSq() === 0 && this.velocity.lengthSq() < 0.0004) {
            this.velocity.set(0, 0, 0);
        }

        const movementPosition = this._getMovementPosition?.() || this.camera.position;
        if (!movementPosition) return;
        this.spatialPlayerYaw ??= new THREE.Euler().setFromQuaternion(
            this.thirdPersonPlayerQuaternion || this.camera.quaternion, 'YXZ').y;
        // Face the requested heading, not wall sliding or contact correction.
        // With no held input, retain the normal facing during release glide.
        const facingVelocity = this.walkInputVelocity || this.velocity;
        if (!cameraSteering && this.directionalMovement !== false
            && facingVelocity.x * facingVelocity.x + facingVelocity.z * facingVelocity.z > 1e-12) {
            this.spatialPlayerYaw = flatlandYawFromMotion(facingVelocity.x, facingVelocity.z, this.spatialPlayerYaw);
        }
        if (this.walkMode) {
            const usedPhysics = this._moveWalkWithPhysics(deltaTime, this.velocity);
            if (!usedPhysics) {
                const previousPosition = movementPosition.clone();
                movementPosition.addScaledVector(this.velocity, deltaTime);
                const resolved = resolveWalkHorizontalMovement({
                    previous: previousPosition,
                    desired: movementPosition,
                    eyeHeight: walkBodyHeight(this),
                    feetY: this.cameraMode === 'third'
                        ? previousPosition.y
                        : previousPosition.y - getFirstPersonCameraHeight(true, this)
                }, this.walkColliders?.values?.() || []);
                movementPosition.x = resolved.x;
                movementPosition.z = resolved.z;
                if (resolved.blockedX) this.velocity.x = 0;
                if (resolved.blockedZ) this.velocity.z = 0;
                this._updateWalkVertical(deltaTime, { usePhysics: false });
            }
        } else {
            movementPosition.addScaledVector(this.velocity, deltaTime);
        }

        if (rotateLeft && !cameraSteering) {
            const angle = this.rotateSpeed * deltaTime;
            this.spatialPlayerYaw += angle;
            if (!this._rotateThirdPersonOrbitOnWorldY?.(angle)) {
                this.camera.rotateOnWorldAxis(new THREE.Vector3(0, 1, 0), angle);
            }
        }
        if (rotateRight && !cameraSteering) {
            const angle = -this.rotateSpeed * deltaTime;
            this.spatialPlayerYaw += angle;
            if (!this._rotateThirdPersonOrbitOnWorldY?.(angle)) {
                this.camera.rotateOnWorldAxis(new THREE.Vector3(0, 1, 0), angle);
            }
        }

        // Keyboard pitch, turning at the same rate as keyboard yaw. Both look
        // helpers clamp to the pole, so a held key stops at the limit instead
        // of rolling the view over. Opposite keys held together cancel, which
        // matches how the yaw pair already behaves.
        const pitchInput = (lookUp ? 1 : 0) - (lookDown ? 1 : 0);
        if (pitchInput !== 0) {
            const angle = pitchInput * this.rotateSpeed * deltaTime;
            if (!this._rotateThirdPersonOrbitOnLocalX?.(angle)) {
                this._rotateFirstPersonPitch(angle);
            }
        }

        // Free look (double-click mouse look)
        if (this.freeLookDelta.x !== 0 || this.freeLookDelta.y !== 0) {
            const look = applyLookPreferences(this.freeLookDelta, {
                sensitivity: this.lookSensitivity,
                invertY: this.invertLookY
            });
            const yaw = -look.x * this.lookSpeed;
            const pitch = -look.y * this.lookSpeed;
            if (!this._rotateThirdPersonOrbitOnWorldY?.(yaw)) {
                this.camera.rotateOnWorldAxis(new THREE.Vector3(0, 1, 0), yaw);
            }
            if (!this._rotateThirdPersonOrbitOnLocalX?.(pitch)) {
                this._rotateFirstPersonPitch(pitch);
            }
            this.freeLookDelta.x = 0;
            this.freeLookDelta.y = 0;
        }

        if (this.cameraMode === 'third') {
            this._syncThirdPersonCamera?.();
        }
    },

    _bindWalkInput() {
        const api = this.grid?.modules?.get?.('core.input')?.api;
        if (!api?.on || !this._walkUpHandler || this._walkInputApi === api) return false;
        this._unbindWalkInput();
        api.on('up', this._walkUpHandler);
        if (this._walkDownHandler) api.on('down', this._walkDownHandler);
        api.onSuppressedKeyDown?.(this._walkSuppressedHandler);
        this._walkInputApi = api;
        return true;
    },

    _unbindWalkInput() {
        if (!this._walkInputApi || !this._walkUpHandler) {
            this._walkInputApi = null;
            this._resetWalkTapGesture();
            return false;
        }
        this._walkInputApi.off?.('up', this._walkUpHandler);
        if (this._walkDownHandler) this._walkInputApi.off?.('down', this._walkDownHandler);
        this._walkInputApi.offSuppressedKeyDown?.(this._walkSuppressedHandler);
        this._walkInputApi = null;
        this._resetWalkTapGesture();
        return true;
    },

    _resetWalkTapGesture() {
        this._lastWalkUpTapAt = null;
        this._lastWalkUpTapCode = null;
    },

    _onWalkDownAction(event) {
        if (!this.crouchToggle || !this.walkMode || !this.walkGrounded || this.viewMode === 'flatland'
            || this.cameraDirector?.isNavigationSuspended?.()
            || event?.defaultPrevented || event?.isComposing || event?.repeat
            || ((event?.ctrlKey || event?.metaKey || event?.altKey) && !/^(Control|Meta|Alt)(Left|Right)$/.test(event?.code || ''))
            || keyboardEventTargetsInteractiveUI(event)) return;
        this._crouchLatched = !this._crouchLatched;
    },

    _canStandFromCrouch() {
        const position = this._getMovementPosition?.() || this.camera?.position;
        if (!position) return false;
        const feet = position.y - (this.cameraMode === 'third' ? 0 : getFirstPersonCameraHeight(true, this));
        const api = this._ensureWalkPhysicsBridge?.();
        if (api?.overlapCapsule) {
            // Test only the space swept by the expanding upper hemisphere.
            // The feet stay fixed, so the supporting floor cannot block standing.
            return api.overlapCapsule({
                a: { x: position.x, y: feet + WALK_CROUCH_HEIGHT - WALK_PLAYER_RADIUS + 0.02, z: position.z },
                b: { x: position.x, y: feet + DEFAULT_WALK_EYE_HEIGHT - WALK_PLAYER_RADIUS, z: position.z },
                radius: WALK_PLAYER_RADIUS - 0.01, triggers: 'exclude', maxResults: 1,
                predicate: metadata => metadata?.oneWayWalkable !== true
            }).length === 0;
        }
        return computeWalkCeilingY(this.walkColliders?.values?.() || [], position.x, position.z,
            feet + WALK_CROUCH_HEIGHT, feet + DEFAULT_WALK_EYE_HEIGHT) === null;
    },

    _setCrouching(next, { force = false } = {}) {
        if (next === (this.crouching === true)) return true;
        if (!next && !force && !this._canStandFromCrouch()) return false;
        this.crouching = next;
        const position = this._getMovementPosition?.() || this.camera?.position;
        const api = this._walkPhysicsControllerApi;
        if (api && position) {
            api.updateController?.(this._walkPhysicsControllerOwnerToken, this._walkPhysicsControllerId, {
                halfHeight: walkBodyHeight(this) / 2 - WALK_PLAYER_RADIUS,
                position: this._walkPhysicsCenter(position)
            });
        }
        this.grid.modules.emit('player:crouch-changed', { crouching: next });
        return true;
    },

    _updateCrouch(deltaTime, held = false) {
        const grounded = this.walkMode && this.walkGrounded && this.viewMode !== 'flatland';
        if (!grounded) this._crouchLatched = false;
        this._setCrouching(!!grounded && (this.crouchToggle ? this._crouchLatched === true : held),
            { force: !this.walkMode || this.viewMode === 'flatland' });
        const oldHeight = getFirstPersonCameraHeight(this.walkMode, this);
        const dt = Number.isFinite(deltaTime) ? THREE.MathUtils.clamp(deltaTime, 0, 0.1) : 0;
        this.crouchAmount = THREE.MathUtils.damp(this.crouchAmount || 0, this.crouching ? 1 : 0, 16, dt);
        if (Math.abs(this.crouchAmount - Number(this.crouching)) < 0.0001) this.crouchAmount = Number(this.crouching);
        if (this.cameraMode !== 'third' && this.camera) {
            this.camera.position.y += getFirstPersonCameraHeight(this.walkMode, this) - oldHeight;
        }
    },

    _onWalkUpAction(event) {
        if (this.renderer?.xr?.isPresenting) return;
        if (this.viewMode === 'flatland') {
            this._resetWalkTapGesture();
            return 'ignored';
        }
        if (event?.defaultPrevented || event?.isComposing
            || event?.repeat || event?.ctrlKey || event?.metaKey || event?.altKey
            || keyboardEventTargetsInteractiveUI(event)) {
            this._resetWalkTapGesture();
            return 'ignored';
        }

        const eventTime = Number(event?.timeStamp);
        const now = Number.isFinite(eventTime)
            ? eventTime
            : (globalThis.performance?.now?.() ?? Date.now());
        const code = typeof event?.code === 'string' && event.code ? event.code : null;
        const elapsed = this._lastWalkUpTapAt === null
            ? Infinity
            : now - this._lastWalkUpTapAt;
        const doubleTap = !!code && code === this._lastWalkUpTapCode
            && elapsed >= 0 && elapsed <= WALK_DOUBLE_TAP_MS;

        if (doubleTap) {
            this._resetWalkTapGesture();
            this.api.toggleWalkMode();
            return 'toggle';
        }
        this._lastWalkUpTapAt = now;
        this._lastWalkUpTapCode = code;
        // Ground contact can remain true when a moving tabletop enters the
        // capsule. Recover its higher walkable top before launching the jump.
        if (this.walkMode && this.walkVerticalVelocity <= 0
            && recoverWalkSupport(this, walkBodyHeight(this))) {
            const position = this._getMovementPosition?.() || this.camera?.position;
            this._teleportWalkPhysicsController?.(position);
        }
        if (this.walkMode && this.walkGrounded) {
            if (this.crouching && !this._setCrouching?.(false)) return 'blocked';
            this._crouchLatched = false;
            this.walkGrounded = false;
            this.walkVerticalVelocity = getSceneMovementSettings(this).jumpSpeed;
            return 'jump';
        }
        return 'tap';
    },

    _updateWalkVertical(deltaTime, { usePhysics = true } = {}) {
        const position = this._getMovementPosition?.() || this.camera?.position;
        if (!this.walkMode || !position) return;
        if (usePhysics && this._moveWalkWithPhysics?.(deltaTime, { x: 0, z: 0 })) return;
        const isThirdPerson = this.cameraMode === 'third';
        const cameraHeight = getFirstPersonCameraHeight(true, this);
        const feetY = position.y - (isThirdPerson ? 0 : cameraHeight);
        const groundedCeiling = feetY + (this.walkGrounded ? WALK_STEP_HEIGHT : 0);
        const groundY = computeWalkGroundY(
            this.walkColliders?.values?.() || [],
            position.x,
            position.z,
            groundedCeiling,
            this._gridFloorBounds
        );
        const groundedPositionY = groundY + (isThirdPerson ? 0 : cameraHeight);
        if (this.walkGrounded && Math.abs(groundY - feetY) <= WALK_STEP_HEIGHT) {
            position.y = groundedPositionY;
            this.walkVerticalVelocity = 0;
            this.walkGrounded = true;
            return;
        }
        if (position.y <= groundedPositionY && this.walkVerticalVelocity <= 0) {
            position.y = groundedPositionY;
            this.walkVerticalVelocity = 0;
            this.walkGrounded = true;
            return;
        }

        const numericDelta = Number(deltaTime);
        const dt = Number.isFinite(numericDelta) && numericDelta > 0
            ? Math.min(numericDelta, WALK_MAX_PHYSICS_DELTA)
            : 0;
        if (dt === 0) return;
        this.walkGrounded = false;
        this.walkVerticalVelocity -= getSceneMovementSettings(this).gravity * dt;
        const headOffset = isThirdPerson
            ? walkBodyHeight(this)
            : walkBodyHeight(this) - cameraHeight;
        const previousHeadY = position.y + headOffset;
        const nextHeadY = previousHeadY + this.walkVerticalVelocity * dt;
        const ceilingY = computeWalkCeilingY(
            this.walkColliders?.values?.() || [],
            position.x,
            position.z,
            previousHeadY,
            nextHeadY
        );
        if (ceilingY !== null) {
            position.y = ceilingY - headOffset;
            this.walkVerticalVelocity = 0;
            return;
        }
        position.y = nextHeadY - headOffset;
        if (position.y <= groundedPositionY) {
            position.y = groundedPositionY;
            this.walkVerticalVelocity = 0;
            this.walkGrounded = true;
        }
    },

    _getWalkGroundY(x, z, maxY = Infinity) {
        return computeWalkGroundY(this.walkColliders?.values?.() || [], x, z, maxY, this._gridFloorBounds);
    },

    _getInteractionCamera() {
        return this.renderCamera || this.navigationCamera || this.camera || null;
    },

    _cancelLeftCameraDrag() {
        const active = this.leftCameraDown;
        this.leftCameraDown = null;
        if (this.leftCameraDelta) this.leftCameraDelta.x = this.leftCameraDelta.y = 0;
        this._leftCameraClick = false;
        this._suppressLeftCameraClick = !!active?.moved;
        if (active) this._endFlatlandPan?.({ keepMiddle: true });
        if (active && !this.freeLookActive && document.pointerLockElement === this.renderer.domElement) {
            document.exitPointerLock?.();
        }
    },

    onCanvasMouseDown(event) {
        if (event.target !== this.renderer.domElement) return;
        if (event.button === 0) {
            this._leftCameraClick = false;
            this._suppressLeftCameraClick = false;
        } else if (this.leftCameraDown) {
            this._cancelLeftCameraDrag();
        }
        const ui = this.grid.modules.get?.('core.ui')?.api;
        const cameraLeft = event.button === 0 && ui?.isLeftDragCameraEnabled?.() === true;
        const clickSelection = event.button === 0 && ui?.isPointerClickSelectionEnabled?.(0) === true;
        // Click selection shares the stationary-click route with camera drag,
        // while object presses still arm a carry that waits for movement.
        if ((cameraLeft || clickSelection) && event.isTrusted !== false && event.sourceCapabilities?.firesTouchEvents !== true
            && ui?.canBeginPointerCamera?.() !== false && !this.freeLookActive) {
            this.leftCameraDown = { travel: 0, moved: false, selectionOnly: !cameraLeft };
            this._leftCameraClick = false;
            this._suppressLeftCameraClick = false;
            if (cameraLeft) {
                document.activeElement?.blur?.();
                event.preventDefault();
                return;
            }
        }
        // TouchControls synthesizes mouse events for its existing edit route;
        // mouse-button assignments must leave that route intact.
        if (event.isTrusted !== false && event.sourceCapabilities?.firesTouchEvents !== true
            && this.grid.modules.get?.('core.ui')?.api?.isPointerToolAssigned?.(event.button)
            && !cameraLeft && !(event.button === 2 && this.grid.modules.get?.('core.ui')?.api?.isRightDragCameraEnabled?.() === true)) {
            event.preventDefault();
            event.stopPropagation();
            return;
        }

        // Middle button on the Flatland canvas drags it like a whiteboard. An
        // object carry keeps the middle button for its own rotate gesture.
        if (event.button === 1 && this.viewMode === 'flatland'
            && event.isTrusted !== false && ui?.canBeginPointerCamera?.() !== false) {
            this.middlePanDown = true;
            this._setFlatlandPanCursor?.(true);
            document.activeElement?.blur?.();
            event.preventDefault(); // no middle-click autoscroll
            return;
        }

        // Right button: arm the menu; it opens on release unless the mouse
        // dragged in between (camera look).
        if (event.button === 2) {
            this.rightDown = { travel: 0, moved: false };
            if (this.grid.modules.get?.('core.ui')?.api?.isRightDragCameraEnabled?.() === false) {
                event.preventDefault();
                event.stopPropagation(); // Do not arm InputController's camera delta collector.
            }
            return;
        }

        // Left button only; other modules use this to start drag-moves.
        if (event.button !== 0) return;

        // World presses can grow into an entity carry or an empty-space
        // marquee. Cancel the browser's native drag-selection gesture at
        // its source so crossing a managed window does not highlight that
        // window's text. preventDefault also suppresses Chromium's normal
        // focus transfer, so release the active window control explicitly
        // before canceling the event; world keybindings must resume as soon
        // as the user returns to the canvas. This listener only runs for the
        // WebGL canvas, so controls keep normal focus and selection otherwise.
        document.activeElement?.blur?.();
        event.preventDefault();

        // Free look: aim through the center crosshair, not the frozen cursor.
        if (this.freeLookActive) {
            this.mouse.set(0, 0);
        } else {
            this.mouse.x = (event.clientX / window.innerWidth) * 2 - 1;
            this.mouse.y = -(event.clientY / window.innerHeight) * 2 + 1;
        }
        setLayerAwareRaycasterFromCamera(
            this.raycaster,
            this.mouse,
            this._getInteractionCamera()
        );

        const screenX = this.freeLookActive ? window.innerWidth / 2 : event.clientX;
        const screenY = this.freeLookActive ? window.innerHeight / 2 : event.clientY;

        const hit = intersectEntityPickupTarget(this.raycaster, this.scene,
            hits => this._sortFlatlandIntersections(hits), { selection: !event.shiftKey });
        if (hit) {
            this.grid.modules.emit('entity:mousedown', {
                entityId: hit.object.userData.entityId
                    || hit.object.userData.selectionEntityId,
                object: hit.object,
                point: hit.point,
                screenX,
                screenY,
                alt: event.altKey,
                shift: event.shiftKey === true,
                clickSelection: this.leftCameraDown?.selectionOnly === true
            });
        } else if (!this.freeLookActive && (!this.leftCameraDown?.selectionOnly
            || ui?.isPointerDragSelectionEnabled?.(0) === true)) {
            // Empty space: modules use this for box selection (which needs
            // a movable cursor, so it's skipped while the pointer is locked).
            this.grid.modules.emit('world:mousedown', {
                screenX: event.clientX,
                screenY: event.clientY,
                shift: event.shiftKey,
                clickSelection: this.leftCameraDown?.selectionOnly === true
            });
        }
    },

    onCanvasClick(event) {
        if (this._suppressLeftCameraClick) {
            this._suppressLeftCameraClick = false;
            event.preventDefault?.();
            event.stopPropagation?.();
            return;
        }
        const cameraSelection = this._leftCameraClick === true;
        this._leftCameraClick = false;
        if (event.isTrusted !== false && event.sourceCapabilities?.firesTouchEvents !== true
            && !cameraSelection && this.grid.modules.get?.('core.ui')?.api?.isPointerToolAssigned?.(event.button ?? 0)) return;
        // Ignore if clicking on UI elements
        if (event.target !== this.renderer.domElement) return;

        // Calculate mouse position in normalized device coordinates (-1 to +1)
        if (this.freeLookActive) {
            this.mouse.set(0, 0);
        } else {
            this.mouse.x = (event.clientX / window.innerWidth) * 2 - 1;
            this.mouse.y = -(event.clientY / window.innerHeight) * 2 + 1;
        }

        // Update the raycaster
        setLayerAwareRaycasterFromCamera(
            this.raycaster,
            this.mouse,
            this._getInteractionCamera()
        );

        const hit = intersectEntityPickupTarget(this.raycaster, this.scene,
            hits => this._sortFlatlandIntersections(hits), { selection: false });

        if (hit) {
            const clickedObject = hit.object;
            const entityId = clickedObject.userData.entityId;

            // Emit click event for other modules to handle
            this.grid.modules.emit('entity:clicked', {
                cameraSelection, shift: event.shiftKey === true, alt: event.altKey === true,
                clickCount: Number.isInteger(event.detail) ? Math.max(1, event.detail) : 1,
                entityId,
                object: clickedObject,
                point: hit.point,
                screenX: this.freeLookActive ? window.innerWidth / 2 : event.clientX,
                screenY: this.freeLookActive ? window.innerHeight / 2 : event.clientY
            });
        } else {
            this.grid.modules.emit('world:clicked', { cameraSelection, shift: event.shiftKey === true });
        }
    },

    onCanvasDoubleClick(event) {
        if (event.isTrusted !== false && event.sourceCapabilities?.firesTouchEvents !== true
            && this.grid.modules.get?.('core.ui')?.api?.isPointerToolAssigned?.(event.button ?? 0)) return;
        if (event.target !== this.renderer.domElement) return;

        // While free look is engaged the real cursor is hidden and frozen;
        // aim through the center crosshair instead of the stale event coords.
        if (this.freeLookActive) {
            this.mouse.set(0, 0);
        } else {
            this.mouse.x = (event.clientX / window.innerWidth) * 2 - 1;
            this.mouse.y = -(event.clientY / window.innerHeight) * 2 + 1;
        }
        setLayerAwareRaycasterFromCamera(
            this.raycaster,
            this.mouse,
            this._getInteractionCamera()
        );

        const hit = intersectEntityPickupTarget(this.raycaster, this.scene,
            hits => this._sortFlatlandIntersections(hits), { selection: false });
        if (hit) {
            // Object handlers claim only actual actions. Ordinary geometry,
            // including locked objects, leaves the mouse-mode gesture available.
            const interaction = {
                entityId: hit.object.userData.entityId,
                object: hit.object,
                point: hit.point,
                screenX: this.freeLookActive ? window.innerWidth / 2 : event.clientX,
                screenY: this.freeLookActive ? window.innerHeight / 2 : event.clientY,
                handled: false
            };
            this.grid.modules.emit('entity:dblclicked', interaction);
            if (interaction.handled) return;
        }

        // Flatland keeps the pointer available for canvas selection and
        // marquee gestures; empty-space double-click must not enter mouse look.
        if (this.viewMode === 'flatland') return;

        // An unclaimed double-click toggles free look (if enabled). On an
        // active touch layer the same gesture swaps between driving and
        // interact mode instead: pointer lock is meaningless without a hover
        // pointer, and this is its mobile counterpart.
        const input = this.grid.modules.get('core.input');
        if (input?.api?.getTouchControls?.()?.active === true) {
            input.api.toggleTouchInteractMode?.();
            return;
        }
        if (this.freeLookActive) {
            document.exitPointerLock?.();
        } else if (this.doubleClickMouseLook) {
            this._freeLookRequested = true;
            try {
                this.renderer.domElement.requestPointerLock?.()?.catch?.(() => {
                    this._freeLookRequested = false;
                });
            } catch (e) {
                this._freeLookRequested = false;
            }
        }
    },

    _bindBrowserCameraDrag(ctx) {
        const bridge = globalThis.window?.gridDesktop?.browserPanel;
        this._browserCameraDragEnabled = null;
        this._browserCameraDragActive = false;
        this._disposeBrowserCameraDrag = null;
        if (!bridge?.onCameraDrag) return;
        const unsubscribe = bridge.onCameraDrag((gesture) => this.onBrowserCameraDrag(gesture));
        let disposed = false;
        const dispose = () => {
            if (disposed) return;
            disposed = true;
            // InputController survives a scene reload. End our press and discard
            // queued look before removing the only listener that can release it.
            this._cancelBrowserCameraDrag();
            bridge.setCameraDragEnabled?.(false);
            unsubscribe();
            this._browserCameraDragEnabled = false;
            this._disposeBrowserCameraDrag = null;
        };
        this._disposeBrowserCameraDrag = dispose;
        ctx.use(dispose);
        this._syncBrowserCameraDrag();
    },

    _cancelBrowserCameraDrag() {
        if (!this._browserCameraDragActive) return;
        this._browserCameraDragActive = false;
        const input = this.grid.modules.get?.('core.input')?.controller;
        input?.onMouseUp({ button: 2 });
        input?.getMouseDelta();
        this.rightDown = null;
        const canvas = this.renderer?.domElement;
        if (canvas && !this.freeLookActive && document.pointerLockElement === canvas) {
            document.exitPointerLock?.();
        }
    },

    _canBrowserCameraDrag() {
        const ui = this.grid.modules.get?.('core.ui')?.api;
        return this.viewMode !== 'flatland' && !this.freeLookActive
            && !this.renderer?.xr?.isPresenting
            && !this.cameraDirector?.isNavigationSuspended?.()
            && ui?.isRightDragCameraEnabled?.() !== false
            && ui?.canBeginPointerCamera?.() !== false;
    },

    _syncBrowserCameraDrag() {
        const bridge = globalThis.window?.gridDesktop?.browserPanel;
        if (!bridge?.setCameraDragEnabled) return;
        const enabled = this._canBrowserCameraDrag();
        if (enabled === this._browserCameraDragEnabled) return;
        this._browserCameraDragEnabled = enabled;
        bridge.setCameraDragEnabled(enabled);
    },

    onBrowserCameraDrag(gesture) {
        const input = this.grid.modules.get?.('core.input')?.controller;
        if (!input) return;
        if (gesture.type === 'end') {
            this._browserCameraDragActive = false;
            input.onMouseUp({ button: 2 });
            this.onWindowMouseUp({ button: 2 });
            return;
        }
        if (this._browserCameraDragEnabled === false || !this._canBrowserCameraDrag()) return;
        if (gesture.type === 'start') {
            this._browserCameraDragActive = true;
            this.rightDown ||= { travel: 0, moved: false };
            input.onMouseDown({ button: 2 });
        }
        // A native host mouseup may already have ended the drag after pointer
        // lock succeeded. A queued guest sample must not restart it.
        if (!this.rightDown || !input.isRightMouseDown) return;
        const event = {
            clientX: this._hoverX,
            clientY: this._hoverY,
            movementX: gesture.movementX,
            movementY: gesture.movementY
        };
        input.onMouseMove(event);
        this.onWindowMouseMove(event);
    },

    onWindowMouseMove(event) {
        // Defer the hover raycast to the next frame; moving over UI
        // elements clears the hover instead of ray-testing through them.
        this._hoverX = event.clientX;
        this._hoverY = event.clientY;
        this._hoverOnCanvas = event.target === this.renderer.domElement || this.freeLookActive;
        this._hoverDirty = true;

        if (this.freeLookActive) {
            this.freeLookDelta.x += event.movementX || 0;
            this.freeLookDelta.y += event.movementY || 0;
        }

        const ld = this.leftCameraDown;
        if (ld) {
            const ui = this.grid.modules.get?.('core.ui')?.api;
            if ((ld.selectionOnly ? ui?.isPointerClickSelectionEnabled?.(0) : ui?.isLeftDragCameraEnabled?.()) !== true) {
                this._cancelLeftCameraDrag();
                return;
            }
            const dx = event.movementX || 0, dy = event.movementY || 0;
            ld.travel += Math.hypot(dx, dy);
            if (!ld.moved && ld.travel > 5) {
                ld.moved = true;
                if (!ld.selectionOnly && this.viewMode !== 'flatland') {
                    try { this.renderer.domElement.requestPointerLock?.()?.catch?.(() => {}); } catch { /* unlocked look still works */ }
                }
            }
            if (ld.moved && !ld.selectionOnly && !this.freeLookActive) {
                // The camera-drag gesture turns the view in 3D and drags the
                // canvas in Flatland.
                if (this.viewMode === 'flatland') this._queueFlatlandPan?.(dx, dy);
                else {
                    this.leftCameraDelta ||= { x: 0, y: 0 };
                    this.leftCameraDelta.x += dx; this.leftCameraDelta.y += dy;
                }
            }
        }

        if (this.middlePanDown) {
            if (this.viewMode === 'flatland' && (event.buttons === undefined || event.buttons & 4)) {
                this._queueFlatlandPan?.(event.movementX || 0, event.movementY || 0);
            } else this._endFlatlandPan?.();
        }

        const rd = this.rightDown;
        if (!rd) return;
        if (rd.moved) {
            if (this.viewMode === 'flatland'
                && this.grid.modules.get?.('core.ui')?.api?.isRightDragCameraEnabled?.() !== false) {
                this._queueFlatlandPan?.(event.movementX || 0, event.movementY || 0);
            }
            return;
        }

        // Use movement deltas rather than client coords: they keep working
        // under pointer lock, where the cursor position freezes.
        rd.travel += Math.hypot(event.movementX || 0, event.movementY || 0);
        if (rd.travel > 5) {
            rd.moved = true;
            if (this.viewMode === 'flatland' || this.grid.modules.get?.('core.ui')?.api?.isRightDragCameraEnabled?.() === false) return;
            // Lock the pointer for the rest of the drag so the camera can
            // turn indefinitely without the cursor hitting the screen edge.
            // Pointer lock can be denied; camera look still works unlocked.
            try {
                this.renderer.domElement.requestPointerLock?.()?.catch?.(() => {});
            } catch (e) { /* ignore */ }
        }
    },

    onWindowMouseUp(event) {
        if (event.button === 1 && this.middlePanDown) {
            this._endFlatlandPan?.();
            return;
        }
        if (event.button === 0 && this.leftCameraDown) {
            const { moved } = this.leftCameraDown;
            this.leftCameraDown = null;
            this._endFlatlandPan?.({ keepMiddle: true });
            this._suppressLeftCameraClick = moved;
            this._leftCameraClick = !moved && event.target === this.renderer.domElement;
            if (!this.freeLookActive && document.pointerLockElement === this.renderer.domElement) document.exitPointerLock?.();
            return;
        }
        if (event.button !== 2 || !this.rightDown) return;

        const { moved } = this.rightDown;
        this.rightDown = null;
        this._browserCameraDragActive = false;
        this._endFlatlandPan?.({ keepMiddle: true });

        // Don't tear down an active free-look session on right-release.
        if (!this.freeLookActive && document.pointerLockElement === this.renderer.domElement) {
            document.exitPointerLock?.();
        }

        // A right-drag was camera look, not a menu request; the menu also
        // shouldn't open when releasing over UI elements. While free look
        // is engaged there's no cursor to use a menu with, so skip it.
        if (moved || this.freeLookActive || event.target !== this.renderer.domElement) return;

        if (this.grid.modules.get?.('core.ui')?.api?.isPointerToolAssigned?.(2)) return;
        this.onCanvasRightClick(event);
    },

    onCanvasRightClick(event) {
        // Calculate mouse position in normalized device coordinates (-1 to +1)
        this.mouse.x = (event.clientX / window.innerWidth) * 2 - 1;
        this.mouse.y = -(event.clientY / window.innerHeight) * 2 + 1;

        // Update the raycaster
        setLayerAwareRaycasterFromCamera(
            this.raycaster,
            this.mouse,
            this._getInteractionCamera()
        );

        const hit = intersectEntityPickupTarget(this.raycaster, this.scene,
            hits => this._sortFlatlandIntersections(hits));
        if (hit) {
            const clickedObject = hit.object;
            const entityId = clickedObject.userData.entityId || clickedObject.userData.selectionEntityId;

            // Emit right-click event for other modules to handle
            this.grid.modules.emit('entity:rightclicked', {
                entityId,
                object: clickedObject,
                point: hit.point,
                screenX: event.clientX,
                screenY: event.clientY
            });
            return;
        }

        // Nothing hit: project onto the ground plane (y = 0) so modules can
        // offer world actions like spawning at that point.
        const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
        const point = new THREE.Vector3();
        if (this.raycaster.ray.intersectPlane(groundPlane, point)) {
            this.grid.modules.emit('world:rightclicked', {
                point,
                screenX: event.clientX,
                screenY: event.clientY
            });
        }
    }
};
