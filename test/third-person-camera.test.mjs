// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { AVATAR_DISC_CENTER_HEIGHT } from '../src/core/avatarDisc.js';
import { InputController } from '../src/modules/core/input/InputController.js';
import { WorldInteractions } from '../src/modules/core/ui/WorldInteractions.js';
import { playerAvatarMotion } from '../shared/avatar-model.js';
import { CapsuleCharacterController } from '../src/modules/core/physics/CharacterController.js';
import { SpatialQueryService } from '../src/modules/core/physics/SpatialQueryService.js';
import SceneModule, {
    CAMERA_MODE_TRANSITION_DURATION,
    avatarCameraHeightKey,
    normalizeAvatarCameraHeightOffsets,
    normalizeAvatarOrbitOrigins,
    DEFAULT_THIRD_PERSON_POSITION_OFFSET,
    DEFAULT_THIRD_PERSON_ROTATION_OFFSET,
    MAX_LOOK_PITCH,
    MAX_THIRD_PERSON_DISTANCE,
    MAX_THIRD_PERSON_POSITION_OFFSET,
    MAX_THIRD_PERSON_ROTATION_OFFSET,
    MIN_THIRD_PERSON_DISTANCE,
    THIRD_PERSON_FIRST_PERSON_DISTANCE,
    THIRD_PERSON_WHEEL_OFFSET_SCALE,
    getFirstPersonCameraHeight,
    normalizeWalkCollider,
    normalizeProfileThirdPersonPositionOffset,
    normalizeThirdPersonPositionOffset,
    normalizeThirdPersonRotationOffset
} from '../src/modules/core/scene/index.js';
import { normalizeLookSensitivity } from '../src/modules/core/scene/LookPreferences.js';

const MODULE_METHODS = [
    '_thirdPersonOffsetQuaternion',
    '_updateTargetingReticleVisibility',
    '_enterThirdPerson',
    '_exitThirdPerson',
    '_syncThirdPersonCamera',
    '_getCameraModeTransitionBlend',
    '_beginCameraModeTransition',
    '_updateCameraModeTransition',
    '_captureThirdPersonViewRotation',
    '_rotateThirdPersonOrbitOnWorldY',
    '_rotateThirdPersonOrbitOnLocalX',
    '_rotateFirstPersonPitch', '_updateFlightRoll', '_clearFlightRoll',
    '_levelFlippedFirstPersonPose',
    '_reconcileExternalThirdPersonCameraChange',
    '_getMovementPosition',
    '_emitThirdPersonOffsetsChanged',
    '_updateWalkVertical',
    'handleInput',
    'onCanvasWheel'
];

const IDLE_KEYS = Object.freeze({
    forward: false,
    backward: false,
    left: false,
    right: false,
    up: false,
    down: false,
    sprint: false,
    rotateLeft: false,
    rotateRight: false,
    lookUp: false,
    lookDown: false
});

// Mouse deltas are consumed once, so each handleInput() call applies only the
// movement staged for it.
function createLookInput() {
    let pending = { x: 0, y: 0 };
    return {
        getKeys: () => ({ ...IDLE_KEYS }),
        getMouseDelta: () => {
            const delta = pending;
            pending = { x: 0, y: 0 };
            return delta;
        },
        look: (x, y) => {
            pending = { x, y };
        }
    };
}

function cameraOrientation(camera) {
    return new THREE.Euler().setFromQuaternion(camera.quaternion, 'YXZ');
}

function createHarness({ walkMode = false, input = null } = {}) {
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(2, walkMode ? getFirstPersonCameraHeight(true) : 3, 4);
    camera.quaternion.identity();
    camera.updateMatrixWorld(true);

    const storageWrites = [];
    const emitted = [];
    const modules = new Map([
        ['core.storage', { api: {
            setUserSetting: (key, value) => storageWrites.push({ key, value })
        } }]
    ]);
    if (input) modules.set('core.input', input);
    const scene = {
        camera,
        cameraMode: 'first',
        thirdPersonPositionOffset: { ...DEFAULT_THIRD_PERSON_POSITION_OFFSET },
        thirdPersonRotationOffset: { ...DEFAULT_THIRD_PERSON_ROTATION_OFFSET },
        thirdPersonPlayerPosition: null,
        thirdPersonPlayerQuaternion: null,
        _thirdPersonSyncedCameraPosition: null,
        _thirdPersonSyncedCameraQuaternion: null,
        _thirdPersonHandoffQuaternion: null,
        _cameraModeTransition: null,
        _thirdPersonVerticalWheelUntil: 0,
        walkMode,
        walkGrounded: walkMode,
        walkVerticalVelocity: 0,
        walkColliders: new Map(),
        velocity: new THREE.Vector3(),
        moveSpeed: 6,
        sprintMultiplier: 2.5,
        rotateSpeed: 1.5,
        lookSpeed: 0.005,
        freeLookDelta: { x: 0, y: 0 },
        freeLookActive: false,
        showTargetingReticle: true,
        showThirdPersonTargetingReticle: true,
        crosshair: { style: { display: 'none' } },
        _resetWalkTapGesture() {},
        grid: { modules: {
            get: (id) => modules.get(id) || null,
            has: (id) => modules.has(id),
            emit: (event, payload) => emitted.push({ event, payload })
        } }
    };
    for (const method of MODULE_METHODS) scene[method] = SceneModule[method].bind(scene);
    scene._scheduleThirdPersonPositionOffsetPersist = () => {
        scene.persistScheduled = (scene.persistScheduled || 0) + 1;
    };
    scene.api = {
        getCameraMode: SceneModule.api.getCameraMode.bind(scene),
        setCameraMode: SceneModule.api.setCameraMode.bind(scene),
        getThirdPersonOffsets: SceneModule.api.getThirdPersonOffsets.bind(scene),
        setThirdPersonPositionOffset:
            SceneModule.api.setThirdPersonPositionOffset.bind(scene),
        setThirdPersonRotationOffset:
            SceneModule.api.setThirdPersonRotationOffset.bind(scene),
        resetThirdPersonOffsets: SceneModule.api.resetThirdPersonOffsets.bind(scene),
        getWalkMode: SceneModule.api.getWalkMode.bind(scene),
        setWalkMode: SceneModule.api.setWalkMode.bind(scene),
        resetMovement: SceneModule.api.resetMovement.bind(scene),
        getPlayerPose: SceneModule.api.getPlayerPose.bind(scene)
    };
    return { scene, storageWrites, emitted, modules };
}

test('browser right-drags rotate the navigation camera and release through the normal input path', (t) => {
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    globalThis.window = { addEventListener() {}, removeEventListener() {} };
    globalThis.document = { pointerLockElement: null };
    const controller = new InputController();
    t.after(() => {
        controller.dispose();
        globalThis.window = previousWindow;
        globalThis.document = previousDocument;
    });
    const input = {
        controller,
        getKeys: () => controller.keys,
        getMouseDelta: () => controller.getMouseDelta()
    };
    const { scene, modules } = createHarness({ input });
    let locks = 0;
    scene.renderer = { domElement: { requestPointerLock: () => { locks++; return Promise.resolve(); } } };
    for (const method of ['_canBrowserCameraDrag', 'onBrowserCameraDrag', 'onWindowMouseMove', 'onWindowMouseUp']) {
        scene[method] = SceneModule[method].bind(scene);
    }
    scene.onBrowserCameraDrag({ type: 'start', movementX: 12, movementY: 4 });
    assert.equal(controller.isRightMouseDown, true);
    assert.equal(scene.rightDown.moved, true);
    assert.equal(locks, 1);
    scene.handleInput(0.016);
    assert.ok(Math.abs(cameraOrientation(scene.camera).y + 0.06) < 1e-8);
    assert.ok(Math.abs(cameraOrientation(scene.camera).x + 0.02) < 1e-8);

    scene.onBrowserCameraDrag({ type: 'move', movementX: -2, movementY: 0 });
    scene.onBrowserCameraDrag({ type: 'end', movementX: 0, movementY: 0 });
    assert.equal(controller.isRightMouseDown, false);
    assert.equal(scene.rightDown, null);
    scene.handleInput(0.016);
    const released = scene.camera.quaternion.clone();
    scene.onBrowserCameraDrag({ type: 'move', movementX: 100, movementY: 100 });
    scene.handleInput(0.016);
    assert.deepEqual(scene.camera.quaternion.toArray(), released.toArray(), 'late samples cannot restart a released drag');

    modules.set('core.ui', { api: { isRightDragCameraEnabled: () => false } });
    scene.onBrowserCameraDrag({ type: 'start', movementX: 30, movementY: 0 });
    assert.equal(controller.isRightMouseDown, false, 'a reassigned right button remains with the page');
    assert.equal(scene.rightDown, null);
});

test('third-person offset normalization clamps unsafe values and preserves defaults', () => {
    assert.deepEqual(normalizeThirdPersonPositionOffset(),
        DEFAULT_THIRD_PERSON_POSITION_OFFSET);
    assert.deepEqual(DEFAULT_THIRD_PERSON_POSITION_OFFSET, { x: 0, y: 0, z: 4 });
    assert.deepEqual(normalizeThirdPersonRotationOffset(),
        DEFAULT_THIRD_PERSON_ROTATION_OFFSET);
    assert.deepEqual(normalizeThirdPersonPositionOffset({
        x: -999,
        y: 999,
        z: 0
    }), {
        x: -MAX_THIRD_PERSON_POSITION_OFFSET,
        y: MAX_THIRD_PERSON_POSITION_OFFSET,
        z: MIN_THIRD_PERSON_DISTANCE
    });
    assert.deepEqual(normalizeThirdPersonPositionOffset({ z: 999 }).z,
        MAX_THIRD_PERSON_DISTANCE);
    assert.equal(normalizeThirdPersonPositionOffset({ x: 2 }, { x: 0, y: 0, z: 0 }).z, 0);
    assert.deepEqual(normalizeThirdPersonRotationOffset({
        x: -999,
        y: 999,
        z: ''
    }), {
        x: -MAX_THIRD_PERSON_ROTATION_OFFSET,
        y: MAX_THIRD_PERSON_ROTATION_OFFSET,
        z: 0
    });
});

test('targeting reticle preferences independently cover first person and offset third person', () => {
    const { scene } = createHarness();
    scene.freeLookActive = true;

    assert.equal(scene._updateTargetingReticleVisibility(), true);
    assert.equal(scene.crosshair.style.display, 'block');

    scene.showTargetingReticle = false;
    assert.equal(scene._updateTargetingReticleVisibility(), false);
    assert.equal(scene.crosshair.style.display, 'none',
        'the first-person preference can hide the reticle');

    scene.api.setCameraMode('third', { persist: false });
    assert.equal(scene.crosshair.style.display, 'none',
        'the default pull-back distance alone never counts as an aim offset');

    scene.api.setThirdPersonPositionOffset({ x: 0.6 }, { persist: false });
    assert.equal(scene.crosshair.style.display, 'block',
        'the independent third-person preference shows the reticle once the aim is offset');

    scene.showThirdPersonTargetingReticle = false;
    assert.equal(scene._updateTargetingReticleVisibility(), false);
    assert.equal(scene.crosshair.style.display, 'none');
});

test('third-person targeting reticle requires an X/Y or rotation offset and locked look', () => {
    const { scene } = createHarness();
    scene.api.setCameraMode('third', { persist: false });
    scene.freeLookActive = true;
    scene.api.setThirdPersonPositionOffset({ x: 0, y: 0, z: 0 }, { persist: false });
    scene.api.setThirdPersonRotationOffset({ x: 0, y: 0, z: 0 }, { persist: false });

    assert.equal(scene._updateTargetingReticleVisibility(), false);
    assert.equal(scene.crosshair.style.display, 'none');

    scene.api.setThirdPersonPositionOffset({ z: 12 }, { persist: false });
    assert.equal(scene._updateTargetingReticleVisibility(), false);
    assert.equal(scene.crosshair.style.display, 'none',
        'position Z is the camera distance, not an aim offset');

    scene.api.setThirdPersonPositionOffset({ x: 0.4 }, { persist: false });
    assert.equal(scene.crosshair.style.display, 'block',
        'a lateral position offset moves the aim off the avatar');

    scene.api.setThirdPersonPositionOffset({ x: 0, y: 1.5 }, { persist: false });
    assert.equal(scene.crosshair.style.display, 'block',
        'a vertical position offset also counts');

    scene.api.setThirdPersonPositionOffset({ y: 0 }, { persist: false });
    assert.equal(scene.crosshair.style.display, 'none',
        'clearing the X/Y offsets hides the reticle even at a far distance');

    scene.api.setThirdPersonRotationOffset({ y: 5 }, { persist: false });
    assert.equal(scene.crosshair.style.display, 'block',
        'rotation-only offsets still need a clear center target');

    scene.freeLookActive = false;
    assert.equal(scene._updateTargetingReticleVisibility(), false);
    assert.equal(scene.crosshair.style.display, 'none',
        'the preference does not turn the reticle into an always-on overlay');
});

test('profiles migrate the former Y default to the camera-origin zero', () => {
    assert.deepEqual(normalizeProfileThirdPersonPositionOffset({
        x: 0,
        y: 1.7,
        z: 4.25
    }), {
        x: 0,
        y: 0,
        z: 4.25
    });
    assert.deepEqual(normalizeProfileThirdPersonPositionOffset({
        x: 0.5,
        y: 2.25,
        z: 4.25
    }), {
        x: 0.5,
        y: 2.25,
        z: 4.25
    }, 'authored Y offsets remain intact');
    assert.deepEqual(normalizeProfileThirdPersonPositionOffset({
        x: 0.5,
        y: 1.7,
        z: 4.25
    }), {
        x: 0.5,
        y: 0,
        z: 4.25
    }, 'migration preserves independently authored X and Z offsets');
});

test('entering third person anchors the avatar without changing the camera rotation', () => {
    const { scene } = createHarness();
    const originalPosition = scene.camera.position.clone();
    const originalQuaternion = scene.camera.quaternion.setFromEuler(
        new THREE.Euler(-0.24, 0.61, 0, 'YXZ')
    ).clone();

    scene.api.setCameraMode('third', { persist: false });

    assert.deepEqual(scene.api.getPlayerPose().position, {
        x: originalPosition.x,
        y: originalPosition.y - AVATAR_DISC_CENTER_HEIGHT,
        z: originalPosition.z
    });
    const playerRoot = scene.thirdPersonPlayerPosition.clone();
    const expectedThirdPersonOffset = new THREE.Vector3(0, 0, 4)
        .applyQuaternion(scene.thirdPersonPlayerQuaternion);
    expectedThirdPersonOffset.y += AVATAR_DISC_CENTER_HEIGHT;
    assert.ok(scene.camera.position.distanceTo(
        playerRoot.add(expectedThirdPersonOffset)
    ) < 1e-9);
    assert.ok(1 - Math.abs(scene.camera.quaternion.dot(originalQuaternion)) < 1e-12,
        'moving into third person preserves the exact view rotation');

    scene.api.setCameraMode('first', { persist: false });
    assert.ok(scene.camera.position.distanceTo(originalPosition) < 1e-9);
    assert.ok(1 - Math.abs(scene.camera.quaternion.dot(originalQuaternion)) < 1e-9);
    assert.equal(scene.thirdPersonPlayerPosition, null);
});

test('Walk Mode anchors the third-person avatar at the grounded body root', () => {
    const { scene } = createHarness({ walkMode: true });
    const firstPersonPosition = scene.camera.position.clone();

    scene.api.setCameraMode('third', { persist: false });

    assert.deepEqual(scene.api.getPlayerPose().position, { x: 2, y: 0, z: 4 });
    assert.deepEqual(scene.camera.position.toArray(), [2, AVATAR_DISC_CENTER_HEIGHT, 8]);

    scene.api.setCameraMode('first', { persist: false });
    assert.ok(scene.camera.position.distanceTo(firstPersonPosition) < 1e-9,
        'returning to first person does not add Walk Mode capsule height');
});

test('Walk Mode preserves the third-person body and camera before gravity takes over', () => {
    const { scene } = createHarness();
    scene.api.setCameraMode('third', { persist: false });
    const flyCameraPosition = scene.camera.position.clone();
    const flyPlayerPosition = scene.thirdPersonPlayerPosition.clone();

    scene.api.setWalkMode(true, { persist: false });

    assert.ok(scene.camera.position.distanceTo(flyCameraPosition) < 1e-9,
        'enabling Walk Mode does not add eye height to the rendered camera');
    assert.ok(scene.thirdPersonPlayerPosition.distanceTo(flyPlayerPosition) < 1e-9,
        'enabling Walk Mode never teleports the avatar root');
    assert.equal(scene.walkGrounded, false);

    scene._updateWalkVertical(0.1, { usePhysics: false });

    assert.ok(scene.thirdPersonPlayerPosition.y < flyPlayerPosition.y,
        'gravity moves the avatar only after the locomotion state changes');
    scene._syncThirdPersonCamera();
    assert.ok(scene.camera.position.y < flyCameraPosition.y,
        'the camera follows the falling avatar');
    const relativeCamera = scene.camera.position.clone()
        .sub(scene.thirdPersonPlayerPosition);
    assert.ok(relativeCamera.distanceTo(
        new THREE.Vector3(0, AVATAR_DISC_CENTER_HEIGHT, 4)
    ) < 1e-9, 'the orbit remains centered on the avatar body while falling');

    scene.api.setWalkMode(false, { persist: false });

    assert.ok(scene.camera.position.y < flyCameraPosition.y,
        'returning to Fly Mode does not undo the gravity-driven movement');
});

test('explicit third-person entry restores a visible distance from a zero transition origin', () => {
    const { scene, storageWrites } = createHarness({ walkMode: true });
    scene.api.setThirdPersonPositionOffset({ z: 0 }, { persist: false });

    scene.api.setCameraMode('third');

    assert.equal(scene.thirdPersonPositionOffset.z, DEFAULT_THIRD_PERSON_POSITION_OFFSET.z);
    assert.deepEqual(scene.camera.position.toArray(), [2, AVATAR_DISC_CENTER_HEIGHT, 8]);
    assert.deepEqual(storageWrites, [
        {
            key: 'thirdPersonPositionOffset',
            value: { ...DEFAULT_THIRD_PERSON_POSITION_OFFSET }
        },
        { key: 'cameraMode', value: 'third' }
    ]);
});

test('wheel zoom and Ctrl-wheel height changes preserve the player anchor', () => {
    const { scene } = createHarness();
    scene.api.setCameraMode('third', { persist: false });
    const anchor = scene.thirdPersonPlayerPosition.clone();
    let prevented = 0;

    assert.equal(scene.onCanvasWheel({
        deltaY: 100,
        deltaMode: 0,
        ctrlKey: false,
        defaultPrevented: false,
        preventDefault: () => { prevented++; }
    }), true);
    assert.equal(scene.thirdPersonPositionOffset.z,
        4 + 100 * THIRD_PERSON_WHEEL_OFFSET_SCALE);
    assert.ok(scene.thirdPersonPlayerPosition.distanceTo(anchor) < 1e-9);

    assert.equal(scene.onCanvasWheel({
        deltaY: -50,
        deltaMode: 0,
        ctrlKey: true,
        defaultPrevented: false,
        preventDefault: () => { prevented++; }
    }), true);
    assert.equal(scene.thirdPersonPositionOffset.y,
        50 * THIRD_PERSON_WHEEL_OFFSET_SCALE);
    assert.ok(scene.thirdPersonPlayerPosition.distanceTo(anchor) < 1e-9);
    assert.equal(prevented, 2);
    assert.equal(scene.persistScheduled, 2);
});

test('wheel zoom crosses at Z 0.4 without changing camera rotation or FOV', () => {
    const { scene, storageWrites } = createHarness();
    assert.equal(THIRD_PERSON_FIRST_PERSON_DISTANCE, 0.4);
    scene.camera.fov = 103;
    scene.camera.quaternion.setFromEuler(new THREE.Euler(-0.28, 0.72, 0, 'YXZ'));
    scene.camera.updateProjectionMatrix();
    scene.api.setCameraMode('third', { persist: false });
    scene.api.setThirdPersonPositionOffset({ z: 0.4 }, { persist: false });
    const anchor = scene.thirdPersonPlayerPosition.clone();
    const zoomInRotation = scene.camera.quaternion.clone();

    assert.equal(scene.onCanvasWheel({
        deltaY: -100,
        deltaMode: 0,
        ctrlKey: false,
        defaultPrevented: false,
        preventDefault() {}
    }), true);
    assert.equal(scene.cameraMode, 'third');
    assert.equal(scene.thirdPersonPositionOffset.z, THIRD_PERSON_FIRST_PERSON_DISTANCE);
    assert.equal(scene._cameraModeTransition?.mode, 'first');
    assert.ok(1 - Math.abs(scene.camera.quaternion.dot(zoomInRotation)) < 1e-12);

    scene._updateCameraModeTransition(CAMERA_MODE_TRANSITION_DURATION / 2);
    assert.equal(scene.cameraMode, 'third');
    assert.equal(scene._getCameraModeTransitionBlend(), 0.5);
    assert.ok(scene.camera.position.distanceTo(anchor) > 0);
    const zoomInOffset = new THREE.Vector3(
        0,
        0,
        THIRD_PERSON_FIRST_PERSON_DISTANCE
    ).applyQuaternion(scene.thirdPersonPlayerQuaternion);
    zoomInOffset.y += AVATAR_DISC_CENTER_HEIGHT
        + DEFAULT_THIRD_PERSON_POSITION_OFFSET.y;
    const firstPersonOffset = new THREE.Vector3(0, AVATAR_DISC_CENTER_HEIGHT, 0);
    assert.ok(scene.camera.position.distanceTo(
        anchor.clone().add(zoomInOffset.lerp(firstPersonOffset, 0.5))
    ) < 1e-9);
    assert.equal(scene.camera.fov, 103);
    assert.ok(1 - Math.abs(scene.camera.quaternion.dot(zoomInRotation)) < 1e-12,
        'the zoom-in transition only translates the camera');

    scene._updateCameraModeTransition(CAMERA_MODE_TRANSITION_DURATION / 2);
    assert.equal(scene.cameraMode, 'first');
    assert.equal(scene.thirdPersonPositionOffset.z, 0);
    const firstPersonPosition = anchor.clone().add(firstPersonOffset);
    assert.ok(scene.camera.position.distanceTo(firstPersonPosition) < 1e-9);
    assert.deepEqual(scene.api.getPlayerPose().position, {
        x: anchor.x,
        y: anchor.y,
        z: anchor.z
    }, 'first person publishes the same body root instead of the name position');
    assert.equal(scene.camera.fov, 103);
    assert.ok(1 - Math.abs(scene.camera.quaternion.dot(zoomInRotation)) < 1e-12,
        'entering first person preserves the handoff rotation');
    assert.deepEqual(storageWrites.at(-1), {
        key: 'thirdPersonPositionOffset',
        value: { x: 0, y: 0, z: 0 }
    });
    assert.deepEqual(storageWrites.at(-2), { key: 'cameraMode', value: 'first' });

    const zoomOutRotation = scene.camera.quaternion.setFromEuler(
        new THREE.Euler(0.18, -0.43, 0, 'YXZ')
    ).clone();
    scene.camera.updateMatrixWorld(true);
    assert.equal(scene.onCanvasWheel({
        deltaY: 20,
        deltaMode: 0,
        ctrlKey: false,
        defaultPrevented: false,
        preventDefault() {}
    }), true);
    assert.equal(scene.cameraMode, 'third');
    assert.equal(scene.thirdPersonPositionOffset.z,
        THIRD_PERSON_FIRST_PERSON_DISTANCE + 20 * THIRD_PERSON_WHEEL_OFFSET_SCALE);
    assert.ok(scene.camera.position.distanceTo(firstPersonPosition) < 1e-9,
        'reverse zoom begins at the disc-centered first-person origin');
    assert.ok(1 - Math.abs(scene.camera.quaternion.dot(zoomOutRotation)) < 1e-12);

    scene._updateCameraModeTransition(CAMERA_MODE_TRANSITION_DURATION / 2);
    assert.ok(1 - Math.abs(scene.camera.quaternion.dot(zoomOutRotation)) < 1e-12,
        'the zoom-out transition only translates the camera');
    scene._updateCameraModeTransition(CAMERA_MODE_TRANSITION_DURATION / 2);
    assert.equal(scene.cameraMode, 'third');
    const zoomOutOffset = new THREE.Vector3(
        0,
        0,
        THIRD_PERSON_FIRST_PERSON_DISTANCE + 20 * THIRD_PERSON_WHEEL_OFFSET_SCALE
    ).applyQuaternion(scene.thirdPersonPlayerQuaternion);
    zoomOutOffset.y += AVATAR_DISC_CENTER_HEIGHT
        + DEFAULT_THIRD_PERSON_POSITION_OFFSET.y;
    assert.ok(scene.camera.position.distanceTo(
        anchor.clone().add(zoomOutOffset)
    ) < 1e-9);
    assert.equal(scene.camera.fov, 103);
    assert.ok(1 - Math.abs(scene.camera.quaternion.dot(zoomOutRotation)) < 1e-12,
        'entering third person preserves the handoff rotation');
});

test('Walk Mode wheel zoom remains at the body-centered first-person origin', () => {
    const { scene } = createHarness({ walkMode: true });
    scene.camera.quaternion.setFromEuler(new THREE.Euler(0, 0.58, 0, 'YXZ'));
    scene.api.setCameraMode('third', { persist: false });
    scene.api.setThirdPersonPositionOffset({ z: THIRD_PERSON_FIRST_PERSON_DISTANCE }, {
        persist: false
    });
    const anchor = scene.thirdPersonPlayerPosition.clone();
    const facing = scene.camera.quaternion.clone();

    scene.onCanvasWheel({
        deltaY: -100,
        deltaMode: 0,
        ctrlKey: false,
        defaultPrevented: false,
        preventDefault() {}
    });
    scene._updateCameraModeTransition(CAMERA_MODE_TRANSITION_DURATION / 2);

    assert.ok(Math.abs(
        scene.camera.position.y - anchor.y - AVATAR_DISC_CENTER_HEIGHT
    ) < 1e-9, 'Walk Mode zoom does not introduce a vertical camera offset');
    assert.ok(1 - Math.abs(scene.camera.quaternion.dot(facing)) < 1e-12);

    scene._updateCameraModeTransition(CAMERA_MODE_TRANSITION_DURATION / 2);
    assert.equal(scene.cameraMode, 'first');
    assert.ok(Math.abs(
        scene.camera.position.y - anchor.y - AVATAR_DISC_CENTER_HEIGHT
    ) < 1e-9);

    scene.onCanvasWheel({
        deltaY: 20,
        deltaMode: 0,
        ctrlKey: false,
        defaultPrevented: false,
        preventDefault() {}
    });
    scene._updateCameraModeTransition(CAMERA_MODE_TRANSITION_DURATION / 2);
    assert.ok(Math.abs(
        scene.camera.position.y - anchor.y - AVATAR_DISC_CENTER_HEIGHT
    ) < 1e-9, 'reverse zoom stays on the body-centered origin');
});

test('zooming into first person preserves facing after look input clears the handoff', () => {
    const { scene } = createHarness({ walkMode: true });
    scene.camera.quaternion.setFromEuler(new THREE.Euler(-0.19, 1.14, 0, 'YXZ'));
    scene.api.setCameraMode('third', { persist: false });
    scene.api.setThirdPersonPositionOffset({ z: THIRD_PERSON_FIRST_PERSON_DISTANCE }, {
        persist: false
    });
    const facing = scene.camera.quaternion.clone();

    scene.onCanvasWheel({
        deltaY: -100,
        deltaMode: 0,
        ctrlKey: false,
        defaultPrevented: false,
        preventDefault() {}
    });
    scene._thirdPersonHandoffQuaternion = null;
    scene._updateCameraModeTransition(CAMERA_MODE_TRANSITION_DURATION);

    assert.equal(scene.cameraMode, 'first');
    assert.ok(1 - Math.abs(scene.camera.quaternion.dot(facing)) < 1e-12,
        'the visible handoff direction is retained instead of recomputing a zero-length look-at');
});

test('position settings move the third-person camera and Y orbit center together', () => {
    const { scene, storageWrites, emitted } = createHarness();
    scene.api.setCameraMode('third', { persist: false });
    const anchor = scene.thirdPersonPlayerPosition.clone();

    assert.deepEqual(scene.api.setThirdPersonPositionOffset({ x: 2, y: 3, z: 6 }), {
        x: 2,
        y: 3,
        z: 6
    });
    assert.deepEqual(scene.api.setThirdPersonRotationOffset({ x: 10, y: 20, z: 30 }), {
        x: 10,
        y: 20,
        z: 30
    });

    assert.ok(scene.thirdPersonPlayerPosition.distanceTo(anchor) < 1e-9);
    assert.ok(scene.camera.position.distanceTo(
        anchor.clone().add(new THREE.Vector3(
            2,
            AVATAR_DISC_CENTER_HEIGHT + 3,
            6
        ))
    ) < 1e-9);
    const expectedRotation = new THREE.Quaternion().setFromEuler(new THREE.Euler(
        THREE.MathUtils.degToRad(10),
        THREE.MathUtils.degToRad(20),
        THREE.MathUtils.degToRad(30),
        'YXZ'
    ));
    const shiftedOrbitCenter = anchor.clone();
    shiftedOrbitCenter.y += AVATAR_DISC_CENTER_HEIGHT + 3;
    const expectedCameraRotation = new THREE.Quaternion()
        .setFromRotationMatrix(new THREE.Matrix4().lookAt(
            scene.camera.position,
            shiftedOrbitCenter,
            scene.camera.up
        ))
        .multiply(expectedRotation)
        .normalize();
    assert.ok(1 - Math.abs(
        scene.camera.quaternion.dot(expectedCameraRotation)
    ) < 1e-9);
    assert.deepEqual(storageWrites.map(({ key }) => key), [
        'thirdPersonPositionOffset',
        'thirdPersonRotationOffset'
    ]);
    assert.equal(emitted.filter(
        ({ event }) => event === 'camera:third-person-offsets-changed'
    ).length, 2);
});

test('third-person movement translates the player anchor and camera together', () => {
    const keys = {
        forward: true,
        backward: false,
        left: false,
        right: false,
        up: false,
        down: false,
        sprint: false,
        rotateLeft: false,
        rotateRight: false
    };
    const input = {
        getKeys: () => keys,
        getMouseDelta: () => ({ x: 0, y: 0 })
    };
    const { scene } = createHarness({ input });
    scene.api.setCameraMode('third', { persist: false });
    const beforeAnchor = scene.thirdPersonPlayerPosition.clone();

    scene.handleInput(0.1);

    assert.ok(scene.thirdPersonPlayerPosition.z < beforeAnchor.z);
    const relativeCamera = scene.camera.position.clone()
        .sub(scene.thirdPersonPlayerPosition);
    assert.ok(relativeCamera.distanceTo(
        new THREE.Vector3(0, AVATAR_DISC_CENTER_HEIGHT, 4)
    ) < 1e-9);
    assert.deepEqual(scene.api.getPlayerPose().position, {
        x: scene.thirdPersonPlayerPosition.x,
        y: scene.thirdPersonPlayerPosition.y,
        z: scene.thirdPersonPlayerPosition.z
    });
});

test('Walk Mode default third-person orbit stays fixed at the avatar disc center', () => {
    const { scene } = createHarness({ walkMode: true });
    scene.api.setCameraMode('third', { persist: false });
    scene._thirdPersonHandoffQuaternion = null;
    scene._syncThirdPersonCamera();
    const cameraPosition = scene.camera.position.clone();
    const playerPosition = scene.thirdPersonPlayerPosition.clone();

    for (let frame = 0; frame < 120; frame++) {
        scene._syncThirdPersonCamera();
    }

    assert.ok(scene.camera.position.distanceTo(cameraPosition) < 1e-12,
        'repeated frame sync never inherits the avatar visual hover bob');
    assert.ok(Math.abs(
        scene.camera.position.y - playerPosition.y
            - AVATAR_DISC_CENTER_HEIGHT
            - DEFAULT_THIRD_PERSON_POSITION_OFFSET.y
    ) < 1e-12);
    const stableCameraOrigin = playerPosition.clone();
    stableCameraOrigin.y += AVATAR_DISC_CENTER_HEIGHT;
    const directionToOrigin = stableCameraOrigin.sub(scene.camera.position).normalize();
    const viewDirection = new THREE.Vector3();
    scene.camera.getWorldDirection(viewDirection);
    assert.ok(viewDirection.dot(directionToOrigin) > 1 - 1e-9,
        'the camera looks at the stable avatar body rather than Walk Mode eye height');
});

test('third-person vertical look orbits the camera around the stable disc center', () => {
    const input = {
        getKeys: () => ({
            forward: false,
            backward: false,
            left: false,
            right: false,
            up: false,
            down: false,
            sprint: false,
            rotateLeft: false,
            rotateRight: false
        }),
        getMouseDelta: () => ({
            x: 0,
            y: (Math.PI / 2) / 0.005
        })
    };
    const { scene } = createHarness({ input });
    scene.api.setCameraMode('third', { persist: false });
    const anchor = scene.thirdPersonPlayerPosition.clone();

    scene.handleInput(0);

    const expectedHeight = Math.sin(MAX_LOOK_PITCH)
        * DEFAULT_THIRD_PERSON_POSITION_OFFSET.z;
    const expectedDepth = Math.cos(MAX_LOOK_PITCH)
        * DEFAULT_THIRD_PERSON_POSITION_OFFSET.z;
    assert.ok(Math.abs(scene.camera.position.x - anchor.x) < 1e-9);
    assert.ok(Math.abs(
        scene.camera.position.z - anchor.z - expectedDepth
    ) < 1e-9);
    assert.ok(Math.abs(
        scene.camera.position.y
            - anchor.y
            - AVATAR_DISC_CENTER_HEIGHT
            - DEFAULT_THIRD_PERSON_POSITION_OFFSET.y
            - expectedHeight
    ) < 1e-9);
    const directionToAvatar = anchor.clone();
    directionToAvatar.y += AVATAR_DISC_CENTER_HEIGHT;
    directionToAvatar.sub(scene.camera.position).normalize();
    const viewDirection = new THREE.Vector3();
    scene.camera.getWorldDirection(viewDirection);
    assert.ok(viewDirection.dot(directionToAvatar) > 1 - 1e-9);
});

test('third-person vertical look stops at the poles without flipping input', () => {
    const { scene } = createHarness();
    scene.api.setCameraMode('third', { persist: false });
    scene._thirdPersonHandoffQuaternion = null;
    const orbitCenter = scene.thirdPersonPlayerPosition.clone();
    orbitCenter.y += AVATAR_DISC_CENTER_HEIGHT;

    scene._rotateThirdPersonOrbitOnLocalX(-Math.PI);
    scene._syncThirdPersonCamera();
    const upperLimitPosition = scene.camera.position.clone();

    assert.ok(upperLimitPosition.y > orbitCenter.y);
    assert.ok(upperLimitPosition.z > orbitCenter.z,
        'overshoot remains on the original side of the north pole');

    scene._rotateThirdPersonOrbitOnLocalX(-Math.PI);
    scene._syncThirdPersonCamera();
    assert.ok(scene.camera.position.distanceTo(upperLimitPosition) < 1e-12,
        'continued input into the pole holds the camera at the limit');

    scene._rotateThirdPersonOrbitOnLocalX(0.25);
    scene._syncThirdPersonCamera();
    assert.ok(scene.camera.position.y < upperLimitPosition.y,
        'reversing the mouse immediately moves away from the pole');
    assert.ok(scene.camera.position.z > upperLimitPosition.z,
        'the orbit continues in the original vertical direction');

    scene._rotateThirdPersonOrbitOnLocalX(Math.PI);
    scene._syncThirdPersonCamera();
    const lowerLimitPosition = scene.camera.position.clone();
    assert.ok(lowerLimitPosition.y < orbitCenter.y);
    assert.ok(lowerLimitPosition.z > orbitCenter.z,
        'overshoot remains on the original side of the south pole');

    scene._rotateThirdPersonOrbitOnLocalX(Math.PI);
    scene._syncThirdPersonCamera();
    assert.ok(scene.camera.position.distanceTo(lowerLimitPosition) < 1e-12,
        'continued input into the opposite pole also holds at the limit');

    scene._rotateThirdPersonOrbitOnLocalX(-0.25);
    scene._syncThirdPersonCamera();
    assert.ok(scene.camera.position.y > lowerLimitPosition.y,
        'reverse input immediately leaves the opposite pole too');
});

test('first-person vertical look stops at the poles without flipping input', () => {
    const input = createLookInput();
    const { scene } = createHarness({ input });
    scene.camera.quaternion.setFromEuler(new THREE.Euler(0, 0.7, 0, 'YXZ'));
    const startingYaw = 0.7;

    input.look(0, -Math.PI / scene.lookSpeed);
    scene.handleInput(0);

    const atNorthPole = cameraOrientation(scene.camera);
    assert.ok(Math.abs(atNorthPole.x - MAX_LOOK_PITCH) < 1e-9,
        'overshoot stops just shy of straight up');
    assert.ok(Math.abs(atNorthPole.y - startingYaw) < 1e-9,
        'the pole lock leaves the heading alone');
    assert.ok(Math.abs(atNorthPole.z) < 1e-9,
        'the view never rolls over at the pole');

    input.look(0, -Math.PI / scene.lookSpeed);
    scene.handleInput(0);
    assert.ok(Math.abs(cameraOrientation(scene.camera).x - MAX_LOOK_PITCH) < 1e-12,
        'continued input into the pole holds the view at the limit');

    input.look(0, 0.25 / scene.lookSpeed);
    scene.handleInput(0);
    assert.ok(Math.abs(
        cameraOrientation(scene.camera).x - (MAX_LOOK_PITCH - 0.25)
    ) < 1e-9, 'reversing the mouse immediately looks back down');

    input.look(0, Math.PI / scene.lookSpeed);
    scene.handleInput(0);
    const atSouthPole = cameraOrientation(scene.camera);
    assert.ok(Math.abs(atSouthPole.x + MAX_LOOK_PITCH) < 1e-9,
        'the opposite pole stops just shy of straight down');
    assert.ok(Math.abs(atSouthPole.y - startingYaw) < 1e-9);
    assert.ok(Math.abs(atSouthPole.z) < 1e-9);

    input.look(0, -0.25 / scene.lookSpeed);
    scene.handleInput(0);
    assert.ok(Math.abs(
        cameraOrientation(scene.camera).x + (MAX_LOOK_PITCH - 0.25)
    ) < 1e-9, 'reverse input immediately leaves the opposite pole too');
});

// Arrow-key tilt is a held action polled from getKeys(), so these drive keys
// rather than a mouse delta. Yaw needs no scene coverage of its own: the arrows
// are a second key on the rotate actions Q/E already exercise.
function createTiltInput(keys) {
    return {
        getKeys: () => keys,
        getMouseDelta: () => ({ x: 0, y: 0 })
    };
}

test('keyboard tilt pitches first person at the yaw rate and holds at the pole', () => {
    const keys = { ...IDLE_KEYS, lookUp: true };
    const { scene } = createHarness({ input: createTiltInput(keys) });

    scene.handleInput(0.5);
    const step = scene.rotateSpeed * 0.5;
    assert.ok(Math.abs(cameraOrientation(scene.camera).x - step) < 1e-9,
        'held tilt turns at the same rate as held Q/E yaw');

    keys.lookDown = true;
    scene.handleInput(0.5);
    assert.ok(Math.abs(cameraOrientation(scene.camera).x - step) < 1e-9,
        'opposite keys cancel rather than fighting');

    keys.lookDown = false;
    for (let frame = 0; frame < 10; frame++) scene.handleInput(0.5);
    const atPole = cameraOrientation(scene.camera);
    assert.ok(Math.abs(atPole.x - MAX_LOOK_PITCH) < 1e-9,
        'holding the key into the pole stops there');
    assert.ok(Math.abs(atPole.z) < 1e-9, 'and never rolls the view over');

    keys.lookUp = false;
    keys.lookDown = true;
    scene.handleInput(0.5);
    assert.ok(Math.abs(
        cameraOrientation(scene.camera).x - (MAX_LOOK_PITCH - step)
    ) < 1e-9, 'the opposite key leaves the pole immediately');
});

test('keyboard tilt orbits the third-person camera around the avatar', () => {
    const keys = { ...IDLE_KEYS, lookUp: true };
    const { scene } = createHarness({ input: createTiltInput(keys) });
    scene.api.setCameraMode('third', { persist: false });
    const anchor = scene.thirdPersonPlayerPosition.clone();

    scene.handleInput(0.5);

    const pitch = scene.rotateSpeed * 0.5;
    const distance = DEFAULT_THIRD_PERSON_POSITION_OFFSET.z;
    const orbitCenter = anchor.clone();
    orbitCenter.y += AVATAR_DISC_CENTER_HEIGHT + DEFAULT_THIRD_PERSON_POSITION_OFFSET.y;
    // Looking up swings the rig below and behind the avatar, the mirror of the
    // mouse-look case that swings it above.
    assert.ok(Math.abs(scene.camera.position.x - orbitCenter.x) < 1e-9);
    assert.ok(Math.abs(
        scene.camera.position.y - orbitCenter.y + Math.sin(pitch) * distance
    ) < 1e-9);
    assert.ok(Math.abs(
        scene.camera.position.z - orbitCenter.z - Math.cos(pitch) * distance
    ) < 1e-9);
    assert.ok(scene.thirdPersonPlayerPosition.distanceTo(anchor) < 1e-9,
        'tilting the view never walks the player');

    const viewDirection = new THREE.Vector3();
    scene.camera.getWorldDirection(viewDirection);
    const toOrbitCenter = orbitCenter.sub(scene.camera.position).normalize();
    assert.ok(viewDirection.dot(toOrbitCenter) > 1 - 1e-9,
        'and the camera keeps looking at the avatar it orbits');
});

test('first-person yaw keeps its direction while the view sits at a pole', () => {
    const input = createLookInput();
    const { scene } = createHarness({ input });

    input.look(0, -Math.PI / scene.lookSpeed);
    scene.handleInput(0);
    input.look(-1 / scene.lookSpeed, 0);
    scene.handleInput(0);

    const orientation = cameraOrientation(scene.camera);
    assert.ok(Math.abs(orientation.y - 1) < 1e-9,
        'turning at the pole yaws in the direction the mouse moved');
    assert.ok(Math.abs(orientation.x - MAX_LOOK_PITCH) < 1e-9,
        'yawing at the limit leaves the pitch where the pole lock put it');
    assert.ok(Math.abs(orientation.z) < 1e-9);
});

test('first-person free look obeys the same pitch limit as mouse look', () => {
    const input = createLookInput();
    const { scene } = createHarness({ input });

    scene.freeLookDelta.x = 0;
    scene.freeLookDelta.y = -Math.PI / scene.lookSpeed;
    scene.handleInput(0);

    const orientation = cameraOrientation(scene.camera);
    assert.ok(Math.abs(orientation.x - MAX_LOOK_PITCH) < 1e-9,
        'free look stops at the pole instead of flipping the view');
    assert.ok(Math.abs(orientation.z) < 1e-9);
    assert.equal(scene.freeLookDelta.y, 0);
});

test('a rotation offset past vertical hands first person an upright camera', () => {
    const input = createLookInput();
    const { scene } = createHarness({ input });
    scene.api.setCameraMode('third', { persist: false });
    // The Cyberdeck allows ±180°, so an authored orbit can sit past vertical.
    scene.api.setThirdPersonRotationOffset({ x: 120 }, { persist: false });
    const flipped = cameraOrientation(scene.camera);
    assert.ok(Math.abs(flipped.z) > Math.PI / 2,
        'the authored third-person camera really is rolled over');
    const facing = new THREE.Vector3();
    scene.camera.getWorldDirection(facing);

    scene.api.setCameraMode('first', { persist: false });

    const handedOver = cameraOrientation(scene.camera);
    assert.ok(Math.abs(handedOver.z) < 1e-9, 'first person arrives upright');
    const firstPersonFacing = new THREE.Vector3();
    scene.camera.getWorldDirection(firstPersonFacing);
    assert.ok(firstPersonFacing.dot(facing) > 1 - 1e-9,
        'levelling the flip keeps the direction the camera faced');

    input.look(0, 600 / scene.lookSpeed);
    scene.handleInput(0);
    assert.ok(cameraOrientation(scene.camera).x < handedOver.x - 1e-6,
        'vertical look still moves the view instead of being trapped');
});

test('a flipped first-person pose recovers on the next look input', () => {
    const input = createLookInput();
    const { scene } = createHarness({ input });
    // Whatever left the view upside down, look input has to be a way out.
    scene.camera.quaternion.setFromEuler(new THREE.Euler(0.4, 0.9, Math.PI, 'YXZ'));
    const facing = new THREE.Vector3();
    scene.camera.getWorldDirection(facing);

    input.look(0, -0.2 / scene.lookSpeed);
    scene.handleInput(0);

    const orientation = cameraOrientation(scene.camera);
    assert.ok(Math.abs(orientation.z) < 1e-9, 'the view levels out');
    assert.ok(Math.abs(orientation.x - 0.6) < 1e-9,
        'the same input then pitches from where the view was pointing');
    assert.ok(Math.abs(orientation.y - 0.9) < 1e-9, 'the heading is untouched');
    assert.ok(facing.length() > 0);
});

test('an authored first-person roll survives the pitch limit', () => {
    const input = createLookInput();
    const { scene } = createHarness({ input });
    // Third-person rotation offsets can hand a tilted camera back to first
    // person. The pole lock bounds pitch; it must not level the authored tilt.
    scene.camera.quaternion.setFromEuler(new THREE.Euler(0, 0, 0.3, 'YXZ'));

    input.look(0, -Math.PI / scene.lookSpeed);
    scene.handleInput(0);

    const orientation = cameraOrientation(scene.camera);
    assert.ok(Math.abs(orientation.x - MAX_LOOK_PITCH) < 1e-9);
    assert.ok(Math.abs(orientation.z - 0.3) < 1e-9,
        'the authored roll is left alone');
});

test('third-person vertical look orbits around the authored Y center', () => {
    const input = {
        getKeys: () => ({
            forward: false,
            backward: false,
            left: false,
            right: false,
            up: false,
            down: false,
            sprint: false,
            rotateLeft: false,
            rotateRight: false
        }),
        getMouseDelta: () => ({
            x: 0,
            y: (Math.PI / 2) / 0.005
        })
    };
    const { scene } = createHarness({ input });
    scene.api.setCameraMode('third', { persist: false });
    scene.api.setThirdPersonPositionOffset({ y: 2 }, { persist: false });
    const anchor = scene.thirdPersonPlayerPosition.clone();

    scene.handleInput(0);

    const shiftedOrbitCenter = anchor.clone();
    shiftedOrbitCenter.y += AVATAR_DISC_CENTER_HEIGHT + 2;
    const expectedHeight = Math.sin(MAX_LOOK_PITCH) * 4;
    const expectedDepth = Math.cos(MAX_LOOK_PITCH) * 4;
    assert.ok(scene.camera.position.distanceTo(
        shiftedOrbitCenter.clone().add(new THREE.Vector3(
            0,
            expectedHeight,
            expectedDepth
        ))
    ) < 1e-9, 'the camera pitches around the Y-shifted center');
    const directionToShiftedCenter = shiftedOrbitCenter
        .sub(scene.camera.position)
        .normalize();
    const viewDirection = new THREE.Vector3();
    scene.camera.getWorldDirection(viewDirection);
    assert.ok(viewDirection.dot(directionToShiftedCenter) > 1 - 1e-9);
});

test('legacy direct camera teleports become player teleports in third person', () => {
    const { scene } = createHarness();
    scene.api.setCameraMode('third', { persist: false });
    scene.camera.position.set(10, 20, 30);

    scene.api.resetMovement();

    assert.deepEqual(scene.api.getPlayerPose().position, { x: 10, y: 20, z: 30 });
    assert.deepEqual(scene.camera.position.toArray(), [
        10,
        20 + AVATAR_DISC_CENTER_HEIGHT,
        34
    ]);
});

test('direct camera teleports in third-person Walk Mode use the active avatar eye height', () => {
    for (const vrm of [false, true]) {
        const { scene } = createHarness({ walkMode: true });
        if (vrm) {
            scene.avatarCameraKey = 'vrm:' + 'a'.repeat(64);
            scene.avatarOrbitOrigins = { [scene.avatarCameraKey]: 1.5 };
            scene.thirdPersonPositionOffset.y = 0.2;
            scene.camera.position.y = getFirstPersonCameraHeight(true, scene);
        }
        scene.api.setCameraMode('third', { persist: false });
        scene.camera.position.set(10, 20, 30);
        scene.api.resetMovement();

        const eyeHeight = getFirstPersonCameraHeight(true, scene);
        assert.deepEqual(scene.api.getPlayerPose().position,
            { x: 10, y: 20 - eyeHeight, z: 30 });
        assert.ok(Math.abs(scene.camera.position.y - 20) < 1e-9,
            'reapplying the orbit offset preserves the authored eye height');
    }
});


test('stationary camera yaw/pitch and free look leave avatar facing unchanged, movement faces travel and mode handoffs retain it', () => {
    const input = createLookInput();
    let keys = { ...IDLE_KEYS };
    input.getKeys = () => keys;
    const { scene } = createHarness({ input });
    const originalYaw = scene.api.getPlayerPose().rotation.y;
    scene.api.setCameraMode('third');
    const before = scene.camera.quaternion.clone();
    input.look(45, 12); scene.handleInput(0.016);
    assert.ok(before.angleTo(scene.camera.quaternion) > 0.1);
    assert.equal(scene.api.getPlayerPose().rotation.y, originalYaw);
    scene.leftCameraDelta = { x: 30, y: 0 }; scene.handleInput(0.016);
    assert.equal(scene.api.getPlayerPose().rotation.y, originalYaw);
    assert.deepEqual(scene.leftCameraDelta, { x: 0, y: 0 });
    scene.freeLookDelta = { x: 25, y: 4 }; scene.handleInput(0.016);
    assert.equal(scene.api.getPlayerPose().rotation.y, originalYaw);
    const previous = scene.thirdPersonPlayerPosition.clone();
    keys = { ...IDLE_KEYS, forward: true }; scene.handleInput(0.1);
    const motion = scene.thirdPersonPlayerPosition.clone().sub(previous);
    const facing = scene.api.getPlayerPose().rotation.y;
    assert.ok(Math.abs(facing - Math.atan2(-motion.x, -motion.z)) < 1e-8);
    scene.velocity.set(0, 0, 0); keys = { ...IDLE_KEYS };
    scene.api.setCameraMode('first'); input.look(20, 0); scene.handleInput(0.016);
    assert.equal(scene.api.getPlayerPose().rotation.y, facing);
    scene.api.setCameraMode('third'); assert.equal(scene.api.getPlayerPose().rotation.y, facing);
});


test('MMO movement retains disk and VRM facing; directional movement restores facing travel', () => {
    for (const mode of ['first', 'third']) for (const avatar of ['disc', 'vrm:' + 'a'.repeat(64)]) {
        const input = createLookInput();
        let keys = { ...IDLE_KEYS };
        input.getKeys = () => keys;
        const { scene } = createHarness({ input });
        let enabled = true;
        const get = scene.grid.modules.get;
        scene.grid.modules.get = id => id === 'core.ui'
            ? { api: { isRightDragCameraEnabled: () => enabled } } : get(id);
        scene.avatarCameraKey = avatar;
        scene.directionalMovement = false;
        scene.api.setCameraMode(mode);
        scene.spatialPlayerYaw = 0.35;
        for (const key of ['left', 'right', 'backward', 'forward']) {
            scene.velocity.set(0, 0, 0);
            keys = { ...IDLE_KEYS, [key]: true };
            const before = { ...scene.api.getPlayerPose().position };
            scene.handleInput(0.1);
            assert.notDeepEqual(scene.api.getPlayerPose().position, before);
            assert.equal(scene.api.getPlayerPose().rotation.y, 0.35, `${avatar} ${mode} ${key} keeps facing`);
        }
        enabled = false;
        scene.directionalMovement = true;
        scene.velocity.set(0, 0, 0);
        keys = { ...IDLE_KEYS, right: true };
        scene.handleInput(0.1);
        assert.ok(Math.abs(scene.api.getPlayerPose().rotation.y + Math.PI / 2) < 1e-8,
            'directional movement faces along travel independently of camera drag');
    }
});

test('MMO keyboard turns the body and forward/back movement follows its heading; directional S turns around', () => {
    for (const mode of ['first', 'third']) {
        const input = createLookInput();
        let keys = { ...IDLE_KEYS };
        input.getKeys = () => keys;
        const { scene } = createHarness({ input });
        scene.api.setCameraMode(mode);
        scene.directionalMovement = false;
        scene.spatialPlayerYaw = 0;
        keys = { ...IDLE_KEYS, rotateLeft: true };
        scene.handleInput(0.2);
        assert.ok(Math.abs(scene.spatialPlayerYaw - 0.3) < 1e-8);
        keys = { ...IDLE_KEYS, backward: true };
        scene.velocity.set(0, 0, 0);
        const before = scene.api.getPlayerPose().position;
        scene.handleInput(0.1);
        const after = scene.api.getPlayerPose();
        assert.ok(after.position.x > before.x && after.position.z > before.z);
        assert.ok(Math.abs(after.rotation.y - 0.3) < 1e-8, 'S backs up without turning');
        scene.directionalMovement = true;
        scene.velocity.set(0, 0, 0);
        scene.handleInput(0.1);
        assert.ok(Math.abs(Math.abs(scene.spatialPlayerYaw - 0.3) - Math.PI) < 1e-8,
            'directional S faces the opposite camera direction');
    }
});

function addWalkWall(scene, backend) {
    scene.walkColliders.set('wall', normalizeWalkCollider({
        center: { x: 2, y: 2, z: 2 }, halfSize: { x: 20, y: 2, z: 0.2 }
    }));
    scene._moveWalkWithPhysics = SceneModule._moveWalkWithPhysics.bind(scene);
    if (backend === 'legacy') {
        scene._ensureWalkPhysicsController = () => null;
        return;
    }
    const service = new SpatialQueryService();
    service.registerProxy('test', { id: 'floor', shape: { type: 'box', halfExtents: { x: 30, y: 0.1, z: 30 } },
        position: { x: 0, y: -0.1, z: 0 } });
    service.registerProxy('test', { id: 'wall', shape: { type: 'box', halfExtents: { x: 20, y: 2, z: 0.2 } },
        position: { x: 2, y: 2, z: 2 } });
    const controller = new CapsuleCharacterController(service, {
        position: SceneModule._walkPhysicsCenter.call(scene, scene._getMovementPosition()),
        radius: 0.35, halfHeight: 0.5, skinWidth: 0.02, stepHeight: 0.3
    });
    scene._ensureWalkPhysicsController = () => ({
        setControllerVelocity: (_owner, _id, velocity) => controller.setVelocity(velocity),
        moveController: (_owner, _id, delta, options) => controller.move(delta, options)
    });
}

test('holding Walk input against a wall keeps facing and gait while collisions stop or slide the body', () => {
    for (const backend of ['physics', 'legacy']) for (const mode of ['first', 'third']) {
        for (const diagonal of [false, true]) {
            const input = createLookInput();
            let keys = { ...IDLE_KEYS, forward: true, right: diagonal };
            input.getKeys = () => keys;
            const { scene } = createHarness({ walkMode: true, input });
            scene.avatarCameraKey = 'vrm:' + 'a'.repeat(64);
            scene.api.setCameraMode(mode);
            addWalkWall(scene, backend);
            const expectedYaw = diagonal ? -Math.PI / 4 : 0;
            for (let frame = 0; frame < 120; frame++) {
                scene.handleInput(1 / 60);
                const pose = scene.api.getPlayerPose();
                assert.ok(Math.abs(pose.rotation.y - expectedYaw) < 1e-8,
                    `${backend} ${mode} diagonal=${diagonal} frame=${frame} faces the held input`);
                assert.ok(pose.position.z > 2.2, 'the wall remains solid');
                assert.equal(playerAvatarMotion(scene), 'walk', 'blocked input keeps the gait active');
            }
            const blocked = scene.api.getPlayerPose().position;
            assert.ok(blocked.z < 2.7, 'the player reached the wall');
            assert.ok(diagonal ? blocked.x > 5 : Math.abs(blocked.x - 2) < 1e-8, 'only the free axis slides');
            keys = { ...IDLE_KEYS };
            for (let frame = 0; frame < 90; frame++) scene.handleInput(1 / 60);
            assert.equal(playerAvatarMotion(scene), 'idle', 'releasing input settles to idle');
            keys = { ...IDLE_KEYS, backward: true };
            scene.handleInput(0.1);
            assert.ok(Math.abs(Math.abs(scene.spatialPlayerYaw) - Math.PI) < 1e-8);
            assert.ok(scene.api.getPlayerPose().position.z > blocked.z, 'backward input moves away');
        }
    }
});

test('contact pushback and idle platform motion cannot turn the avatar around', () => {
    const input = createLookInput();
    let keys = { ...IDLE_KEYS, forward: true };
    input.getKeys = () => keys;
    const { scene, modules } = createHarness({ walkMode: true, input });
    scene.api.setCameraMode('third');
    scene._moveWalkWithPhysics = () => {
        scene.thirdPersonPlayerPosition.z += 0.001;
        scene.velocity.set(0, 0, 0);
        return true;
    };
    scene.spatialPlayerYaw = 0.7;
    for (let i = 0; i < 10; i++) {
        scene.handleInput(1 / 60);
        assert.ok(Math.abs(scene.spatialPlayerYaw) < 1e-8, 'pushback never becomes a heading');
    }
    keys = { ...IDLE_KEYS };
    scene.handleInput(1 / 60);
    assert.ok(Math.abs(scene.spatialPlayerYaw) < 1e-8, 'passive displacement preserves idle facing');
    assert.equal(playerAvatarMotion(scene), 'idle');

    keys = { ...IDLE_KEYS, forward: true };
    scene.handleInput(1 / 60);
    scene.api.resetMovement();
    assert.equal(playerAvatarMotion(scene), 'idle', 'teleport/reset clears held animation state');
    scene.handleInput(1 / 60);
    scene.cameraDirector = { isNavigationSuspended: () => true };
    scene.handleInput(1 / 60);
    assert.equal(playerAvatarMotion(scene), 'idle', 'authored cameras suspend the gait');
    scene.cameraDirector = null;
    scene.handleInput(1 / 60);
    modules.delete('core.input');
    scene.handleInput(1 / 60);
    assert.equal(playerAvatarMotion(scene), 'idle', 'input unload clears held animation state');
});

test('right camera steering owns facing between mouse samples in both movement modes', () => {
    for (const mode of ['first', 'third']) for (const directional of [false, true]) {
        for (const avatar of ['disc', 'vrm:' + 'a'.repeat(64)]) {
            const input = createLookInput();
            let keys = { ...IDLE_KEYS };
            input.getKeys = () => keys;
            const { scene } = createHarness({ input });
            scene.api.setCameraMode(mode);
            scene.directionalMovement = directional;
            scene.avatarCameraKey = avatar;
            scene.disableRightDragVrmTurning = false;
            scene.rightDown = { moved: true };
            for (const key of ['left', 'right', 'forward', 'backward', 'rotateLeft', 'rotateRight']) {
                keys = { ...IDLE_KEYS, [key]: true };
                for (const delta of [30, 0, 0, -10, 0, 0]) {
                    input.look(delta, 0);
                    scene.handleInput(0.016);
                    const orbit = mode === 'third' ? scene.thirdPersonPlayerQuaternion : scene.camera.quaternion;
                    const yaw = new THREE.Euler().setFromQuaternion(orbit, 'YXZ').y;
                    assert.ok(Math.abs(scene.api.getPlayerPose().rotation.y - yaw) < 1e-8,
                        `${avatar} ${mode} directional=${directional} ${key} delta=${delta}`);
                }
            }
            scene.rightDown = null;
            scene.velocity.set(0, 0, 0);
            keys = { ...IDLE_KEYS, backward: true };
            const retained = scene.spatialPlayerYaw;
            scene.handleInput(0.1);
            if (directional) assert.ok(Math.abs(scene.spatialPlayerYaw - retained) > 1,
                'directional travel regains facing after the drag ends');
            else assert.equal(scene.spatialPlayerYaw, retained, 'MMO backing up retains facing');
        }
    }
});

test('right camera steering uses the new heading for movement in the same frame and honors avatar turning opt-out', () => {
    for (const mode of ['first', 'third']) for (const directional of [false, true]) {
        const input = createLookInput();
        input.getKeys = () => ({ ...IDLE_KEYS, forward: true });
        const { scene } = createHarness({ input });
        scene.api.setCameraMode(mode);
        scene.directionalMovement = directional;
        scene.rightDown = { moved: true };
        const before = scene.api.getPlayerPose().position;
        input.look(100, 0);
        scene.handleInput(0.1);
        const after = scene.api.getPlayerPose();
        const travelYaw = Math.atan2(-(after.position.x - before.x), -(after.position.z - before.z));
        assert.ok(Math.abs(travelYaw - after.rotation.y) < 1e-8, 'no prior-heading movement frame');
        scene.disableRightDragDiscTurning = true;
        scene.directionalMovement = false;
        const retained = scene.spatialPlayerYaw;
        input.look(30, 0); scene.handleInput(0.1);
        assert.equal(scene.spatialPlayerYaw, retained, 'orbit-only preference still keeps independent body facing');
    }
});

test('right camera drag turns the identity disk by default and can be disabled', () => {
    for (const mode of ['first', 'third']) {
        const input = createLookInput();
        const { scene } = createHarness({ input });
        scene.api.setCameraMode(mode);
        scene.rightDown = { moved: true };
        const root = { ...scene.api.getPlayerPose().position };
        input.look(45, 12); scene.handleInput(0.016);
        const orbit = mode === 'third' ? scene.thirdPersonPlayerQuaternion : scene.camera.quaternion;
        const yaw = new THREE.Euler().setFromQuaternion(orbit, 'YXZ').y;
        assert.ok(Math.abs(scene.api.getPlayerPose().rotation.y - yaw) < 1e-8);
        assert.notEqual(yaw, 0);
        assert.deepEqual(scene.api.getPlayerPose().position, root, 'turning does not move the body');
        scene.disableRightDragDiscTurning = true;
        const view = scene.camera.quaternion.clone();
        input.look(30, 0); scene.handleInput(0.016);
        assert.ok(view.angleTo(scene.camera.quaternion) > 0.01);
        assert.equal(scene.api.getPlayerPose().rotation.y, yaw);
    }
});

test('touch look turns either avatar and drives forward along the new heading in the same frame', () => {
    for (const mode of ['first', 'third']) for (const directional of [false, true]) {
        for (const avatar of ['disc', 'vrm:' + 'a'.repeat(64)]) {
            const input = createLookInput();
            let looking = true;
            let keys = { ...IDLE_KEYS };
            input.isTouchLooking = () => looking;
            input.getKeys = () => keys;
            const { scene, modules } = createHarness({ input });
            scene.api.setCameraMode(mode);
            scene.directionalMovement = directional;
            scene.avatarCameraKey = avatar;
            // These are desktop mouse preferences, not touch navigation gates.
            scene.disableRightDragDiscTurning = true;
            scene.disableRightDragVrmTurning = true;
            modules.set('core.ui', { api: { isRightDragCameraEnabled: () => false } });
            const before = scene.api.getPlayerPose().position;
            input.look(100, 12);
            scene.handleInput(0.1);
            const facing = scene.spatialPlayerYaw;
            assert.ok(Math.abs(facing + 0.5) < 1e-8, `${avatar} ${mode} turns with touch`);
            assert.deepEqual(scene.api.getPlayerPose().position, before, 'looking alone does not translate');

            keys = { ...IDLE_KEYS, forward: true };
            input.look(30, 0);
            scene.handleInput(0.1);
            const after = scene.api.getPlayerPose();
            const travelYaw = Math.atan2(-(after.position.x - before.x), -(after.position.z - before.z));
            assert.ok(Math.abs(travelYaw - after.rotation.y) < 1e-8, 'forward uses this frame\'s heading');
            assert.ok(Math.abs(after.rotation.y + 0.65) < 1e-8);

            keys = { ...IDLE_KEYS, right: true, rotateLeft: true };
            scene.handleInput(0.1);
            assert.ok(Math.abs(scene.spatialPlayerYaw + 0.65) < 1e-8, 'steering persists between samples');
            looking = false;
            scene.velocity.set(0, 0, 0);
            keys = { ...IDLE_KEYS, backward: true };
            scene.handleInput(0.1);
            if (directional) assert.ok(Math.abs(scene.spatialPlayerYaw + 0.65) > 1,
                'directional travel regains facing after release');
            else assert.ok(Math.abs(scene.spatialPlayerYaw + 0.65) < 1e-8,
                'MMO travel retains the new heading after release');
        }
    }
});

test('right-drag turning defaults off for VRMs and switches between independent avatar preferences', () => {
    for (const mode of ['first', 'third']) {
        const input = createLookInput();
        const { scene } = createHarness({ input });
        scene.api.setCameraMode(mode);
        scene.rightDown = { moved: true };
        scene.avatarCameraKey = 'vrm:' + 'a'.repeat(64);
        const originalYaw = scene.api.getPlayerPose().rotation.y;
        const originalView = scene.camera.quaternion.clone();
        input.look(45, 0); scene.handleInput(0.016);
        assert.equal(scene.api.getPlayerPose().rotation.y, originalYaw, 'VRM remains independent by default');
        assert.ok(originalView.angleTo(scene.camera.quaternion) > 0.01, 'camera still orbits');
        scene.disableRightDragVrmTurning = false;
        scene.disableRightDragDiscTurning = true;
        input.look(30, 0); scene.handleInput(0.016);
        const vrmYaw = scene.api.getPlayerPose().rotation.y;
        assert.notEqual(vrmYaw, originalYaw, 'VRM can opt into turning independently');
        scene.avatarCameraKey = 'disc';
        input.look(30, 0); scene.handleInput(0.016);
        assert.equal(scene.api.getPlayerPose().rotation.y, vrmYaw, 'disk setting applies as soon as the avatar changes');
        scene.disableRightDragDiscTurning = false;
        input.look(30, 0); scene.handleInput(0.016);
        assert.notEqual(scene.api.getPlayerPose().rotation.y, vrmYaw, 'disk can turn independently');
    }
});

function avatarHeightHarness(options) {
    const h = createHarness(options);
    for (const name of ['_persistAvatarCameraHeight', '_restoreAvatarCameraHeight']) h.scene[name] = SceneModule[name].bind(h.scene);
    h.scene.avatarCameraKey = 'disc'; h.scene.avatarCameraHeightOffsets = {}; h.scene.avatarOrbitOrigins = {};
    for (const name of ['getAvatarOrbitOrigin', 'setAvatarOrbitOriginHeight', 'captureAvatarOrbitOrigin', 'resetAvatarOrbitOrigin']) h.scene.api[name] = SceneModule.api[name].bind(h.scene);
    return h;
}
const avatarA = { kind: 'vrm', hash: 'a'.repeat(64), name: 'A.vrm', size: 100 };
const avatarB = { kind: 'vrm', hash: 'b'.repeat(64), name: 'B.vrm', size: 100 };

test('avatar scale moves the orbit and eye height without changing body, collision, distance or calibrated heights', () => {
    for (const mode of ['first', 'third']) {
        const { scene, storageWrites } = avatarHeightHarness({ walkMode: true });
        scene._restoreAvatarCameraHeight({ avatarModel: avatarA });
        scene.api.setAvatarOrbitOriginHeight(1.5);
        scene.api.setThirdPersonPositionOffset({ x: 0.2, y: 0.1, z: 3 });
        scene.api.setCameraMode(mode);
        if (mode === 'third') { scene._rotateThirdPersonOrbitOnLocalX(0.4); scene._syncThirdPersonCamera(); }
        const body = scene.api.getPlayerPose();
        const camera = scene.camera.position.clone();
        const view = scene.camera.quaternion.clone();
        const capsule = SceneModule._walkPhysicsCenter.call(scene, scene._getMovementPosition());
        for (const scale of [2, 0.25, 4, 1, 0.5, 1]) {
            scene._restoreAvatarCameraHeight({ avatarModel: { ...avatarA, scale } });
            assert.ok(Math.abs(scene.camera.position.y - camera.y - 1.6 * (scale - 1)) < 1e-8);
            assert.equal(scene.camera.position.x, camera.x); assert.equal(scene.camera.position.z, camera.z);
            assert.ok(view.angleTo(scene.camera.quaternion) < 1e-7);
            const nextBody = scene.api.getPlayerPose();
            assert.ok(new THREE.Vector3().copy(nextBody.position).distanceTo(body.position) < 1e-8);
            assert.deepEqual(nextBody.rotation, body.rotation);
            assert.ok(new THREE.Vector3().copy(SceneModule._walkPhysicsCenter.call(scene, scene._getMovementPosition())).distanceTo(capsule) < 1e-8);
            assert.equal(scene.api.getAvatarOrbitOrigin().height, 1.5 * scale);
            assert.equal(scene.api.getAvatarOrbitOrigin().currentHeight, 1.6 * scale);
            assert.equal(scene.thirdPersonPositionOffset.y, 0.1);
            assert.equal(scene.avatarOrbitOrigins[avatarCameraHeightKey(avatarA)], 1.5);
        }
        const restored = avatarHeightHarness().scene;
        restored.avatarOrbitOrigins = normalizeAvatarOrbitOrigins(storageWrites.filter(w => w.key === 'avatarOrbitOrigins').at(-1).value);
        restored.avatarCameraHeightOffsets = normalizeAvatarCameraHeightOffsets(storageWrites.filter(w => w.key === 'avatarCameraHeightOffsets').at(-1).value);
        restored._restoreAvatarCameraHeight({ avatarModel: { ...avatarA, scale: 2 } });
        assert.equal(restored.api.getAvatarOrbitOrigin().currentHeight, 3.2, 'saved heights are scaled once on restoration');
        restored._restoreAvatarCameraHeight({ avatarModel: avatarB });
        assert.equal(restored.api.getAvatarOrbitOrigin().currentHeight, AVATAR_DISC_CENTER_HEIGHT);
        restored._restoreAvatarCameraHeight({ avatarModel: { ...avatarA, scale: 2 } });
        assert.equal(restored.api.getAvatarOrbitOrigin().currentHeight, 3.2);
    }
});

test('capturing and clearing a scaled orbit origin preserve framing and store the calibration at 1x', () => {
    for (const scale of [0.25, 0.5, 2, 4]) for (const mode of ['first', 'third']) {
        const { scene } = avatarHeightHarness();
        scene._restoreAvatarCameraHeight({ avatarModel: { ...avatarA, scale } });
        scene.api.setThirdPersonPositionOffset({ y: 1.3 });
        scene.api.setCameraMode(mode);
        const camera = scene.camera.position.clone();
        assert.equal(scene.api.captureAvatarOrbitOrigin().height, 1.6 * scale);
        assert.ok(camera.distanceTo(scene.camera.position) < 1e-9);
        assert.equal(scene.avatarOrbitOrigins[avatarCameraHeightKey(avatarA)], 1.6);
        scene.api.resetAvatarOrbitOrigin();
        assert.ok(camera.distanceTo(scene.camera.position) < 1e-9);
        scene.api.setAvatarOrbitOriginHeight(1.5 * scale);
        assert.equal(scene.api.getAvatarOrbitOrigin().height, 1.5 * scale);
        scene._restoreAvatarCameraHeight({ avatarModel: avatarA });
        assert.equal(scene.api.getAvatarOrbitOrigin().height, 1.5);
    }
});

test('crouched VRM calibration preserves the camera, feet and capsule across origin capture and reset', () => {
    for (const scale of [0.25, 1, 4]) for (const mode of ['first', 'third']) {
        const { scene } = avatarHeightHarness({ walkMode: true });
        scene._restoreAvatarCameraHeight({ avatarModel: { ...avatarA, scale } });
        scene.api.setThirdPersonPositionOffset({ y: 1.3 });
        scene.api.setCameraMode(mode);
        scene.crouching = true;
        scene.crouchAmount = 1;
        if (mode === 'first') scene.camera.position.y = getFirstPersonCameraHeight(true, scene);
        else scene._syncThirdPersonCamera();
        const camera = scene.camera.position.clone();
        const feet = scene.api.getPlayerPose().position;
        const capsule = SceneModule._walkPhysicsCenter.call(scene, scene._getMovementPosition());
        for (const action of ['captureAvatarOrbitOrigin', 'resetAvatarOrbitOrigin']) {
            scene.api[action]();
            assert.ok(camera.distanceTo(scene.camera.position) < 1e-8, `${mode} ${action} preserves framing`);
            assert.ok(new THREE.Vector3().copy(scene.api.getPlayerPose().position).distanceTo(feet) < 1e-8,
                `${mode} ${action} preserves feet`);
            assert.ok(new THREE.Vector3().copy(SceneModule._walkPhysicsCenter.call(scene, scene._getMovementPosition())).distanceTo(capsule) < 1e-8);
        }
        assert.ok(Math.abs(getFirstPersonCameraHeight(true, scene) - 1.6 * scale * 0.78) < 1e-8);
    }
});

test('VRM orbit height remains the first-person eye origin during wheel handoff, without moving the body or capsule', () => {
    const { scene } = avatarHeightHarness({ walkMode: true });
    const root = scene.api.getPlayerPose().position;
    scene._restoreAvatarCameraHeight({ avatarModel: avatarA });
    scene.api.setCameraMode('third');
    scene.api.setThirdPersonPositionOffset({ y: 1.5, z: 0.4 });
    const capsule = SceneModule._walkPhysicsCenter.call(scene, scene.thirdPersonPlayerPosition);
    scene._beginCameraModeTransition('first');
    scene._updateCameraModeTransition(CAMERA_MODE_TRANSITION_DURATION);
    assert.equal(scene.cameraMode, 'first');
    assert.ok(Math.abs(scene.camera.position.y - (root.y + AVATAR_DISC_CENTER_HEIGHT + 1.5)) < 1e-9);
    assert.deepEqual(scene.api.getPlayerPose().position, root);
    assert.deepEqual(SceneModule._walkPhysicsCenter.call(scene, scene.camera.position), capsule);
    scene._updateWalkVertical(0.016, { usePhysics: false });
    assert.deepEqual(scene.api.getPlayerPose().position, root);
    scene.api.setCameraMode('third');
    assert.deepEqual(scene.api.getPlayerPose().position, root);
});

test('camera Y is stored separately for the disc and each stable VRM hash, restored on switches and persisted independently of filename', () => {
    const { scene, storageWrites } = avatarHeightHarness();
    const root = scene.api.getPlayerPose().position;
    scene.api.setThirdPersonPositionOffset({ y: 0.4 });
    scene._restoreAvatarCameraHeight({ avatarModel: avatarA });
    assert.equal(scene.thirdPersonPositionOffset.y, 0);
    scene.api.setThirdPersonPositionOffset({ y: 1.7 });
    scene._restoreAvatarCameraHeight({ avatarModel: avatarB });
    assert.equal(scene.thirdPersonPositionOffset.y, 0);
    scene.api.setThirdPersonPositionOffset({ y: 2.1 });
    scene._restoreAvatarCameraHeight({ avatarModel: { ...avatarA, name: 'Renamed.vrm' } });
    assert.equal(scene.thirdPersonPositionOffset.y, 1.7);
    assert.ok(Math.abs(scene.api.getPlayerPose().position.y - root.y) < 1e-9);
    assert.equal(scene.api.getPlayerPose().position.x, root.x);
    assert.equal(scene.api.getPlayerPose().position.z, root.z);
    assert.ok(Math.abs(scene.camera.position.y - (root.y + AVATAR_DISC_CENTER_HEIGHT + 1.7)) < 1e-9);
    scene._restoreAvatarCameraHeight({ avatarModel: { kind: 'disc' } });
    assert.equal(scene.thirdPersonPositionOffset.y, 0.4);
    assert.ok(Math.abs(scene.api.getPlayerPose().position.y - root.y) < 1e-9);
    assert.equal(scene.api.getPlayerPose().position.x, root.x);
    assert.equal(scene.api.getPlayerPose().position.z, root.z);
    const saved = storageWrites.filter(({ key }) => key === 'avatarCameraHeightOffsets').at(-1).value;
    assert.deepEqual(saved, { disc: 0.4, [avatarCameraHeightKey(avatarA)]: 1.7, [avatarCameraHeightKey(avatarB)]: 2.1 });
    const restored = avatarHeightHarness().scene;
    restored.avatarCameraHeightOffsets = normalizeAvatarCameraHeightOffsets(JSON.parse(JSON.stringify(saved)));
    restored.thirdPersonPositionOffset.y = restored.avatarCameraHeightOffsets.disc;
    restored._restoreAvatarCameraHeight({ avatarModel: avatarA });
    assert.equal(restored.thirdPersonPositionOffset.y, 1.7, 'explicit VRM Y=1.7 is not a legacy disc default');
    restored._restoreAvatarCameraHeight({ avatarModel: avatarB });
    assert.equal(restored.thirdPersonPositionOffset.y, 2.1);
});

test('avatar camera height persistence drops invalid identities/values and clamps authored offsets', () => {
    const key = avatarCameraHeightKey(avatarA);
    assert.deepEqual(normalizeAvatarCameraHeightOffsets({ disc: 0.5, [key]: 100000, fake: 1, ['vrm:'+'c'.repeat(64)]: NaN }),
        { disc: 0.5, [key]: MAX_THIRD_PERSON_POSITION_OFFSET });
});


test('capturing a VRM orbit origin preserves camera and body pose while making camera Y relative to the saved height', () => {
    for (const mode of ['first', 'third']) {
        const { scene, storageWrites } = avatarHeightHarness();
        scene._restoreAvatarCameraHeight({ avatarModel: avatarA });
        scene.api.setThirdPersonPositionOffset({ y: 1.3 });
        scene.api.setCameraMode(mode);
        if (mode === 'third') { scene._rotateThirdPersonOrbitOnLocalX(0.4); scene._syncThirdPersonCamera(); }
        const camera = scene.camera.position.clone();
        const view = scene.camera.quaternion.clone();
        const body = scene.api.getPlayerPose();
        const result = scene.api.captureAvatarOrbitOrigin();
        assert.equal(result.height, 1.6);
        assert.equal(scene.thirdPersonPositionOffset.y, 0);
        assert.ok(camera.distanceTo(scene.camera.position) < 1e-9, 'capture does not move the camera even when pitched');
        assert.ok(view.angleTo(scene.camera.quaternion) < 1e-7);
        assert.deepEqual(scene.api.getPlayerPose(), body);
        scene.api.setThirdPersonPositionOffset({ y: 0.2 });
        assert.equal(scene.api.getAvatarOrbitOrigin().currentHeight, 1.8);
        assert.equal(scene.api.getAvatarOrbitOrigin().height, 1.6);
        assert.equal(storageWrites.filter(write => write.key === 'avatarOrbitOrigins').at(-1).value[avatarCameraHeightKey(avatarA)], 1.6);
        const beforeClear = scene.camera.position.clone();
        const cleared = scene.api.resetAvatarOrbitOrigin();
        assert.equal(cleared.custom, false);
        assert.equal(cleared.height, AVATAR_DISC_CENTER_HEIGHT);
        assert.ok(beforeClear.distanceTo(scene.camera.position) < 1e-9);
        assert.equal(storageWrites.filter(write => write.key === 'avatarOrbitOrigins').at(-1).value[avatarCameraHeightKey(avatarA)], undefined);
    }
});

test('manual VRM origins persist by hash and restore across avatar switches without moving the player', () => {
    const { scene, storageWrites } = avatarHeightHarness();
    const root = scene.api.getPlayerPose().position;
    scene._restoreAvatarCameraHeight({ avatarModel: avatarA });
    scene.api.setThirdPersonPositionOffset({ y: -1 });
    const belowFeet = scene.camera.position.clone();
    assert.equal(scene.api.captureAvatarOrbitOrigin(), null, 'out-of-range capture cannot shift the view');
    assert.ok(belowFeet.distanceTo(scene.camera.position) < 1e-9);
    scene.api.setAvatarOrbitOriginHeight(1.55);
    assert.equal(getFirstPersonCameraHeight(false, scene), 1.55);
    scene._restoreAvatarCameraHeight({ avatarModel: avatarB });
    assert.equal(scene.api.getAvatarOrbitOrigin().height, AVATAR_DISC_CENTER_HEIGHT);
    scene.api.setAvatarOrbitOriginHeight(1.9);
    assert.equal(scene.api.setAvatarOrbitOriginHeight(1.2, { avatarKey: avatarCameraHeightKey(avatarA) }), null, 'stale UI cannot change another avatar');
    scene._restoreAvatarCameraHeight({ avatarModel: { ...avatarA, name: 'renamed.vrm' } });
    assert.equal(scene.api.getAvatarOrbitOrigin().height, 1.55);
    assert.ok(Math.abs(root.y - scene.api.getPlayerPose().position.y) < 1e-9);
    const saved = storageWrites.filter(write => write.key === 'avatarOrbitOrigins').at(-1).value;
    const restored = avatarHeightHarness().scene;
    restored.avatarOrbitOrigins = normalizeAvatarOrbitOrigins(JSON.parse(JSON.stringify(saved)));
    restored._restoreAvatarCameraHeight({ avatarModel: avatarB });
    assert.equal(restored.api.getAvatarOrbitOrigin().height, 1.9);
    restored._restoreAvatarCameraHeight({ avatarModel: { kind: 'disc' } });
    assert.equal(restored.api.setAvatarOrbitOriginHeight(1.7), null);
    assert.equal(getFirstPersonCameraHeight(false, restored), AVATAR_DISC_CENTER_HEIGHT);
    assert.deepEqual(normalizeAvatarOrbitOrigins({ [avatarCameraHeightKey(avatarA)]: 100, disc: 2, invalid: 3, [avatarCameraHeightKey(avatarB)]: NaN }), { [avatarCameraHeightKey(avatarA)]: MAX_THIRD_PERSON_POSITION_OFFSET });
});

test('VRM fades only during camera mode handoff while zoom preserves body and capsule origins', () => {
    const { scene } = createHarness({ walkMode: true });
    scene.api.getLocalAvatarOpacity = SceneModule.api.getLocalAvatarOpacity.bind(scene);
    scene.avatarCameraKey = 'vrm:' + 'a'.repeat(64);
    scene.avatarOrbitOrigins = { [scene.avatarCameraKey]: 1.5 };
    scene.camera.position.y = 1.5;
    scene.api.setCameraMode('third', { persist: false });
    const root = scene.api.getPlayerPose().position;
    const center = () => SceneModule._walkPhysicsCenter.call(scene, scene._getMovementPosition());
    const capsule = center();
    const zoom = deltaY => scene.onCanvasWheel({ deltaY, preventDefault() {} });
    for (const z of [1.1, 0.75, 0.4]) {
        scene.api.setThirdPersonPositionOffset({ z }, { persist: false });
        const alpha = scene.api.getLocalAvatarOpacity();
        assert.equal(alpha, 1, 'even close third-person views stay fully opaque before handoff');
        assert.deepEqual(scene.api.getPlayerPose().position, root);
        assert.deepEqual(center(), capsule);
    }
    for (let cycle = 0; cycle < 3; cycle++) {
        zoom(-240);
        for (let frame = 0; frame < 20; frame++) {
            scene._updateCameraModeTransition(0.01);
            assert.deepEqual(scene.api.getPlayerPose().position, root);
            assert.deepEqual(center(), capsule);
            const expected = scene._getCameraModeTransitionBlend();
            assert.equal(scene.api.getLocalAvatarOpacity(), expected);
            if (frame === 9) assert.ok(Math.abs(expected - 0.5) < 1e-9);
        }
        assert.equal(scene.cameraMode, 'first');
        assert.equal(scene.api.getLocalAvatarOpacity(), 0);
        zoom(240);
        assert.equal(scene.api.getLocalAvatarOpacity(), 0, 'reverse handoff starts hidden');
        for (let frame = 0; frame < 20; frame++) {
            scene._updateCameraModeTransition(0.01);
            assert.deepEqual(scene.api.getPlayerPose().position, root);
            assert.deepEqual(center(), capsule);
        }
        assert.equal(scene.api.getLocalAvatarOpacity(), 1, 'completed third-person entry restores full opacity');
        scene.api.setThirdPersonPositionOffset({ z: 0.4 }, { persist: false });
    }
    scene.avatarCameraKey = 'disc';
    assert.equal(scene.api.getLocalAvatarOpacity(), 1, 'third-person discs retain their presentation');
    scene.viewMode = 'flatland';
    assert.equal(scene.api.getLocalAvatarOpacity(), 1, 'Flatland avatars remain visible');
});


test('floor-authored third-person Walk spawns recover scaled VRM origins without scaling the capsule', () => {
    const { scene } = createHarness({ walkMode: true });
    scene.avatarCameraKey = 'vrm:' + 'b'.repeat(64);
    scene.avatarOrbitOrigins = { [scene.avatarCameraKey]: 1.7 };
    scene.avatarCameraScale = 2;
    scene.walkColliders = new Map([['floor', { shape: 'box',
        center: { x: 0, y: -0.1, z: 0 }, halfSize: { x: 20, y: 0.1, z: 20 },
        solid: true, walkable: true }]]);
    scene.api.setCameraMode('third', { persist: false });
    scene.camera.position.set(-0.04773102176304242, 0.019947832832071355, 8.284120658752116);
    scene.api.resetMovement();
    assert.ok(Math.abs(scene.api.getPlayerPose().position.y) < 1e-9);
    assert.ok(Math.abs(scene.camera.position.y - 3.4) < 1e-9);
    assert.equal(scene.walkGrounded, true);
});

function pitchedFlightHarness({ pitch, cameraDirectedFlight, walkMode = false, keys, moveAxis = null }) {
    const input = createLookInput();
    input.getKeys = () => ({ ...IDLE_KEYS, ...keys });
    if (moveAxis) input.getMoveAxis = () => moveAxis;
    const { scene } = createHarness({ input, walkMode });
    scene.cameraDirectedFlight = cameraDirectedFlight;
    scene._rotateFirstPersonPitch(pitch);
    scene.camera.updateMatrixWorld(true);
    return scene;
}

function flightStep(scene) {
    // A long step reaches the target velocity so the direction is unambiguous.
    scene.velocity.set(0, 0, 0);
    const before = scene.camera.position.clone();
    scene.handleInput(1);
    return scene.camera.position.clone().sub(before);
}

test('Fly Mode stays level by default and follows the view pitch only when camera-directed', () => {
    const pitch = THREE.MathUtils.degToRad(30);
    const level = flightStep(pitchedFlightHarness({ pitch, cameraDirectedFlight: false, keys: { forward: true } }));
    assert.ok(Math.abs(level.y) < 1e-9, 'default forward stays level while looking up');
    assert.ok(level.z < 0);

    const climb = flightStep(pitchedFlightHarness({ pitch, cameraDirectedFlight: true, keys: { forward: true } }));
    assert.ok(climb.y > 0, 'looking up and pressing forward climbs');
    assert.ok(Math.abs(Math.atan2(climb.y, -climb.z) - pitch) < 1e-6, 'travel follows the view pitch');
    assert.ok(Math.abs(climb.length() - level.length()) < 1e-6, 'speed matches level flight');

    const back = flightStep(pitchedFlightHarness({ pitch, cameraDirectedFlight: true, keys: { backward: true } }));
    assert.ok(back.y < 0 && back.z > 0, 'backward reverses the camera direction');

    const dive = flightStep(pitchedFlightHarness({ pitch: -pitch, cameraDirectedFlight: true, keys: { forward: true } }));
    assert.ok(dive.y < 0, 'looking down and pressing forward descends');

    const strafe = flightStep(pitchedFlightHarness({ pitch, cameraDirectedFlight: true, keys: { right: true } }));
    assert.ok(Math.abs(strafe.y) < 1e-9 && strafe.x > 0, 'strafing stays lateral');

    const ascend = flightStep(pitchedFlightHarness({ pitch, cameraDirectedFlight: true, keys: { up: true } }));
    assert.ok(ascend.y > 0 && Math.abs(ascend.x) < 1e-9 && Math.abs(ascend.z) < 1e-9,
        'the explicit ascend binding remains available');

    const combined = flightStep(pitchedFlightHarness({
        pitch, cameraDirectedFlight: true, keys: { forward: true, up: true }
    }));
    assert.ok(combined.length() <= level.length() + 1e-6, 'forward plus ascend does not outrun level flight');
});

test('camera-directed flight applies to analog sticks and stays out of Walk Mode and third person', () => {
    const pitch = THREE.MathUtils.degToRad(45);
    const stick = flightStep(pitchedFlightHarness({
        pitch, cameraDirectedFlight: true, keys: {}, moveAxis: { x: 0, y: 0.5 }
    }));
    assert.ok(stick.y > 0, 'a forward stick climbs toward the view');
    const fullStick = flightStep(pitchedFlightHarness({
        pitch, cameraDirectedFlight: true, keys: {}, moveAxis: { x: 0, y: 1 }
    }));
    assert.ok(Math.abs(stick.length() / fullStick.length() - 0.5) < 1e-6, 'partial stick keeps its throttle');

    const walkScene = pitchedFlightHarness({
        pitch, cameraDirectedFlight: true, walkMode: true, keys: { forward: true }
    });
    walkScene._moveWalkWithPhysics = () => true;
    walkScene.handleInput(1);
    assert.equal(walkScene.walkInputVelocity.y, 0, 'Walk Mode requests level travel');
    assert.ok(walkScene.walkInputVelocity.z < 0);

    const input = createLookInput();
    input.getKeys = () => ({ ...IDLE_KEYS, forward: true });
    const { scene } = createHarness({ input });
    scene.cameraDirectedFlight = true;
    scene.api.setCameraMode('third');
    scene._rotateThirdPersonOrbitOnLocalX(pitch);
    scene.velocity.set(0, 0, 0);
    const before = { ...scene.api.getPlayerPose().position };
    scene.handleInput(1);
    const after = scene.api.getPlayerPose().position;
    assert.ok(Math.abs(after.y - before.y) < 1e-9, 'third person keeps level travel');
    assert.notDeepEqual(after, before);
});

test('camera-directed flight stays bounded at the pitch clamp', () => {
    for (const sign of [1, -1]) {
        const scene = pitchedFlightHarness({
            pitch: sign * Math.PI, cameraDirectedFlight: true, keys: { forward: true }
        });
        const level = flightStep(pitchedFlightHarness({
            pitch: 0, cameraDirectedFlight: true, keys: { forward: true }
        }));
        const step = flightStep(scene);
        assert.ok(Math.sign(step.y) === sign, 'flies toward the clamped view');
        assert.ok(Math.abs(step.length() - level.length()) < 1e-6, 'speed unchanged at the clamp');
        assert.ok(Math.abs(step.y) / step.length() <= Math.sin(MAX_LOOK_PITCH) + 1e-9);
        const strafe = flightStep(pitchedFlightHarness({
            pitch: sign * Math.PI, cameraDirectedFlight: true, keys: { left: true }
        }));
        assert.ok(Math.abs(strafe.y) < 1e-9 && Math.abs(strafe.length() - level.length()) < 1e-6,
            'strafe stays level and full speed at the clamp');
    }
});

test('opt-in flight follows camera yaw even when MMO free look separates body and view', () => {
    for (const enabled of [false, true]) {
        const scene = pitchedFlightHarness({
            pitch: Math.PI / 6, cameraDirectedFlight: enabled, keys: { forward: true }
        });
        scene.directionalMovement = false;
        scene.spatialPlayerYaw = 0;
        scene.camera.rotateOnWorldAxis(new THREE.Vector3(0, 1, 0), Math.PI / 2);
        const view = scene.camera.getWorldDirection(new THREE.Vector3());
        const direction = flightStep(scene).normalize();
        const expected = enabled ? view : new THREE.Vector3(0, 0, -1);
        assert.ok(direction.distanceTo(expected) < 1e-6, 'flight must use both axes from the same heading');
        assert.equal(scene.spatialPlayerYaw, 0, 'looking around does not turn the avatar');
    }
});

test('camera-directed flight respects immersive XR, authored cameras and Flatland navigation', () => {
    for (const mode of ['xr', 'authored', 'flatland']) {
        const scene = pitchedFlightHarness({
            pitch: Math.PI / 4, cameraDirectedFlight: true, keys: { forward: true }
        });
        let flatlandSteps = 0;
        if (mode === 'xr') scene.renderer = { xr: { isPresenting: true } };
        if (mode === 'authored') scene.cameraDirector = { isNavigationSuspended: () => true };
        if (mode === 'flatland') {
            scene.viewMode = 'flatland';
            scene._handleFlatlandInput = () => { flatlandSteps++; };
        }
        assert.equal(flightStep(scene).length(), 0, mode);
        assert.equal(flatlandSteps, mode === 'flatland' ? 1 : 0);
    }
});

test('flight holds a roll past inverted during look and eases back while walking', () => {
    const input = createLookInput();
    const controls = { rollLeft: true };
    input.getFlightControls = () => controls;
    const { scene } = createHarness({ input });
    scene.cameraDirectedFlight = true;
    scene.handleInput(0.75);
    controls.rollLeft = false;
    input.look(25, -10);
    scene.handleInput(0.1);
    const held = cameraOrientation(scene.camera);
    scene._moveWalkWithPhysics = () => true;
    assert.ok(Math.abs(held.z - 0.75 * Math.PI) < 1e-6);
    scene.api.setWalkMode(true);
    assert.ok(Math.abs(cameraOrientation(scene.camera).z - held.z) < 1e-6);
    scene.handleInput(0.225);
    assert.ok(Math.abs(cameraOrientation(scene.camera).z - held.z / 2) < 1e-6);
    scene.handleInput(0.225);
    const end = cameraOrientation(scene.camera);
    assert.ok(Math.abs(end.z) < 1e-6);
    assert.ok(Math.abs(end.x - held.x) < 1e-6 && Math.abs(end.y - held.y) < 1e-6);
});

test('flight levels via both keys without rolling again during staggered release', () => {
    const input = createLookInput();
    const controls = { rollRight: true };
    input.getFlightControls = () => controls;
    const { scene } = createHarness({ input });
    scene.cameraDirectedFlight = true;
    scene.handleInput(0.25);
    assert.ok(cameraOrientation(scene.camera).z < 0);
    controls.rollLeft = true;
    scene.handleInput(0.1);
    controls.rollRight = false;
    scene.handleInput(0.4);
    scene.handleInput(0.1);
    assert.ok(Math.abs(cameraOrientation(scene.camera).z) < 1e-6);
});

test('wheel round trip removes only the flight bank before capturing the handoff', () => {
    const { scene } = createHarness();
    scene.cameraDirectedFlight = true;
    scene.camera.rotation.set(-0.3, 0.7, 0.1, 'YXZ');
    const initial = scene.camera.quaternion.clone();
    scene._updateFlightRoll({ rollLeft: true }, 0.25);
    const wheel = deltaY => scene.onCanvasWheel({ deltaY, deltaMode: 0, preventDefault() {} });
    assert.equal(wheel(100), true);
    assert.equal(scene._flightRoll, 0);
    assert.ok(scene._cameraModeTransition.quaternion.angleTo(initial) < 1e-6);
    assert.ok(scene._thirdPersonHandoffQuaternion.angleTo(initial) < 1e-6);
    scene._updateCameraModeTransition(CAMERA_MODE_TRANSITION_DURATION);
    assert.equal(scene.cameraMode, 'third');
    assert.equal(wheel(-100), true);
    scene._updateCameraModeTransition(CAMERA_MODE_TRANSITION_DURATION);
    assert.equal(scene.cameraMode, 'first');
    assert.ok(scene.camera.quaternion.angleTo(initial) < 1e-6);
});

test('Go To replaces a flight bank without applying it again on leveling or walking', () => {
    for (const walk of [false, true]) {
        const { scene, modules } = createHarness();
        const entity = { position: new THREE.Vector3(7, 2, -3), mesh: new THREE.Mesh(new THREE.BoxGeometry()) };
        entity.mesh.position.copy(entity.position);
        modules.set('core.entities', { api: { get: () => entity } });
        modules.set('core.scene', scene);
        const interactions = new WorldInteractions(scene.grid);
        scene.cameraDirectedFlight = true;
        scene._updateFlightRoll({ rollLeft: true }, 0.25);
        if (walk) scene._updateFlightRoll({ rollLeft: true, rollRight: true }, 0.1);
        assert.equal(interactions.goToEntity('target'), true);
        const targetView = scene.camera.quaternion.clone();
        assert.ok(Math.abs(cameraOrientation(scene.camera).z) < 1e-6);
        if (walk) scene.api.setWalkMode(true);
        scene._updateFlightRoll(walk ? null : { rollLeft: true, rollRight: true }, 0.5);
        assert.ok(scene.camera.quaternion.angleTo(targetView) < 1e-6);
        assert.equal(scene._flightRoll, 0);
        assert.equal(scene._rollReset, null);
    }
});

test('coordinate teleports retain a live flight bank until explicitly leveled', () => {
    const { scene, modules } = createHarness();
    modules.set('core.scene', scene);
    const interactions = new WorldInteractions(scene.grid);
    const position = { x: 3, y: 4, z: 5 };
    scene._updateFlightRoll({ rollRight: true }, 0.25);
    const banked = scene.camera.quaternion.clone();
    for (const lookAt of [null, position, { x: NaN, y: 0, z: 1 }]) {
        assert.equal(interactions.teleportTo(position, { lookAt }), true);
        assert.ok(scene.camera.quaternion.angleTo(banked) < 1e-6);
        assert.ok(Math.abs(scene._flightRoll + Math.PI / 4) < 1e-6);
    }
    scene._updateFlightRoll({ rollLeft: true, rollRight: true }, 0.5);
    assert.ok(Math.abs(cameraOrientation(scene.camera).z) < 1e-6);
});

test('look speed and invert reach mouse, touch and mouse look but not controllers', () => {
    const input = createLookInput();
    const { scene } = createHarness({ input });
    const turn = (stage) => {
        scene.camera.quaternion.identity();
        stage();
        scene.handleInput(0.016);
        const { x, y } = cameraOrientation(scene.camera);
        return { yaw: Number(y.toFixed(6)), pitch: Number(x.toFixed(6)) };
    };
    const drag = () => input.look(20, 10);
    const mouseLook = () => { scene.freeLookDelta = { x: 20, y: 10 }; };

    // A scene restored without the preference keeps the original speed.
    assert.deepEqual(turn(drag), { yaw: -0.1, pitch: -0.05 });
    scene.lookSensitivity = 2;
    scene.invertLookY = true;
    assert.deepEqual(turn(drag), { yaw: -0.2, pitch: 0.1 });
    assert.deepEqual(turn(mouseLook), { yaw: -0.2, pitch: 0.1 });

    input.getDeviceLookDelta = () => ({ x: 20, y: 10 });
    assert.deepEqual(turn(drag), { yaw: -0.1, pitch: -0.05 }, 'a stick keeps its own speed and direction');
});

test('look speed rejects unusable values and stays in range', () => {
    for (const value of [undefined, null, '', 'fast', NaN]) assert.equal(normalizeLookSensitivity(value), 1);
    assert.equal(normalizeLookSensitivity('0.5'), 0.5);
    assert.equal(normalizeLookSensitivity(0), 0.1);
    assert.equal(normalizeLookSensitivity(50), 3);
});

test('third-person collision shortens only the view, then restores zoom when clear', () => {
    const { scene, modules, storageWrites } = createHarness({ walkMode: true });
    const physics = new SpatialQueryService();
    modules.set('core.physics', { api: physics });
    const wall = {
        shape: { type: 'box', halfExtents: { x: 5, y: 2, z: 0.05 } },
        position: { x: 2, y: 2, z: 6 }
    };
    physics.registerProxy('room', { ...wall, id: 'wall' });
    physics.registerProxy('room', { ...wall, id: 'sensor', trigger: true, position: { x: 2, y: 2, z: 5 } });
    const eye = scene.camera.position.clone();
    scene.api.setCameraMode('third', { persist: false });
    const root = scene.thirdPersonPlayerPosition.clone();
    const clipped = scene.camera.position.clone();
    assert.ok(clipped.z > 5.6 && clipped.z < 5.85);
    assert.equal(scene._reconcileExternalThirdPersonCameraChange(), false);
    assert.equal(scene.thirdPersonPositionOffset.z, 4);
    scene.thirdPersonCameraCollision = false;
    scene._syncThirdPersonCamera();
    assert.equal(scene.camera.position.z, 8);
    scene.thirdPersonCameraCollision = true;
    scene._syncThirdPersonCamera();
    assert.deepEqual(scene.camera.position, clipped);
    physics.unregisterProxy('room', 'wall');
    scene._syncThirdPersonCamera();
    assert.equal(scene.camera.position.z, 8);
    assert.deepEqual(scene.thirdPersonPlayerPosition, root);
    scene.api.setCameraMode('first', { persist: false });
    assert.deepEqual(scene.camera.position, eye);
    assert.deepEqual(storageWrites, []);
});

test('long third-person orbits stop at thin walls and follow a replacement physics service', () => {
    const { scene, modules } = createHarness();
    scene.thirdPersonPositionOffset.z = 50;
    scene.api.setCameraMode('third', { persist: false });
    const physics = new SpatialQueryService();
    physics.registerProxy('room', {
        id: 'partition', position: { x: 2, y: 3, z: 43.26 },
        shape: { type: 'box', halfExtents: { x: 5, y: 3, z: 0.001 } }
    });
    modules.set('core.physics', { api: physics });
    scene._syncThirdPersonCamera();
    assert.ok(scene.camera.position.z > 43 && scene.camera.position.z < 43.16);
    modules.set('core.physics', { api: new SpatialQueryService() });
    scene._syncThirdPersonCamera();
    assert.equal(scene.camera.position.z, 54);
});
