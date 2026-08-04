import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { PresenceManager } from '../src/modules/core/presence/PresenceManager.js';
import SceneModule, {
    DEFAULT_FLATLAND_VIEW_HEIGHT,
    FLATLAND_CAMERA_ALTITUDE,
    MAX_FLATLAND_VIEW_HEIGHT,
    MIN_FLATLAND_VIEW_HEIGHT,
    flatlandYawFromMotion,
    getFirstPersonCameraHeight,
    normalizeFlatlandViewHeight,
    updateFlatlandCameraProjection
} from '../src/modules/core/scene/index.js';

const FLATLAND_METHODS = [
    '_setNavigationCamera',
    '_groundFlatlandPlayer',
    '_syncFlatlandCamera',
    '_enterFlatland',
    '_exitFlatland',
    '_handleFlatlandInput',
    '_updateTargetingReticleVisibility',
    'handleInput',
    'onCanvasWheel'
];

function createInput(keys = {}) {
    let mouseReads = 0;
    return {
        getKeys: () => ({
            forward: false,
            backward: false,
            left: false,
            right: false,
            up: false,
            down: false,
            sprint: false,
            ...keys
        }),
        getMoveAxis: () => null,
        getKeyboardMoveAxis: () => null,
        getMouseDelta: () => {
            mouseReads++;
            return { x: 30, y: -20 };
        },
        get mouseReads() {
            return mouseReads;
        }
    };
}

function createHarness({
    cameraMode = 'first',
    input = createInput(),
    walkMode = false
} = {}) {
    const camera = new THREE.PerspectiveCamera(75, 2, 0.1, 1000);
    camera.position.set(2, 3, 4);
    camera.quaternion.setFromEuler(new THREE.Euler(-0.2, 0.6, 0, 'YXZ'));
    camera.updateMatrixWorld(true);
    const flatlandCamera = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.1, 1000);
    flatlandCamera.up.set(0, 0, -1);

    const storageWrites = [];
    const emitted = [];
    const modules = new Map([
        ['core.input', input],
        ['core.storage', { api: {
            setUserSetting: (key, value) => storageWrites.push({ key, value })
        } }]
    ]);
    const scene = {
        camera,
        flatlandCamera,
        navigationCamera: camera,
        renderCamera: camera,
        cameraMode,
        viewMode: 'spatial',
        flatlandViewHeight: DEFAULT_FLATLAND_VIEW_HEIGHT,
        flatlandPlayerPosition: new THREE.Vector3(),
        flatlandPlayerYaw: 0,
        thirdPersonPlayerPosition: cameraMode === 'third'
            ? new THREE.Vector3(2, 2, 4)
            : null,
        thirdPersonPlayerQuaternion: cameraMode === 'third'
            ? new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0.6, 0, 'YXZ'))
            : null,
        thirdPersonPositionOffset: { x: 0, y: 0, z: 4 },
        thirdPersonRotationOffset: { x: 0, y: 0, z: 0 },
        _thirdPersonHandoffQuaternion: null,
        walkMode,
        _preferredWalkMode: walkMode,
        walkVerticalVelocity: 0,
        walkColliders: new Map(),
        velocity: new THREE.Vector3(),
        moveSpeed: 6,
        sprintMultiplier: 2.5,
        freeLookDelta: { x: 0, y: 0 },
        freeLookActive: false,
        _freeLookRequested: false,
        _flatlandForward: new THREE.Vector3(0, 0, -1),
        _flatlandRight: new THREE.Vector3(1, 0, 0),
        crosshair: { style: { display: 'block' }, remove() {} },
        _resetWalkTapGesture() {},
        _reconcileExternalThirdPersonCameraChange() {},
        _scheduleFlatlandViewHeightPersist() {
            this.persistScheduled = (this.persistScheduled || 0) + 1;
        },
        _syncThirdPersonCamera() {
            this.thirdPersonSyncs = (this.thirdPersonSyncs || 0) + 1;
        },
        grid: {
            modules: {
                get: (id) => modules.get(id) || null,
                has: (id) => modules.has(id),
                emit: (event, payload) => emitted.push({ event, payload })
            }
        }
    };
    scene.cameraDirector = {
        isNavigationActive: () => true,
        isNavigationSuspended: () => false,
        setNavigationCamera(next) {
            scene.renderCamera = next;
            return true;
        }
    };
    for (const method of FLATLAND_METHODS) {
        scene[method] = SceneModule[method].bind(scene);
    }
    scene.api = {
        getCameraMode: SceneModule.api.getCameraMode.bind(scene),
        getViewMode: SceneModule.api.getViewMode.bind(scene),
        setViewMode: SceneModule.api.setViewMode.bind(scene),
        getFlatlandViewHeight: SceneModule.api.getFlatlandViewHeight.bind(scene),
        setFlatlandViewHeight: SceneModule.api.setFlatlandViewHeight.bind(scene),
        getPlayerPose: SceneModule.api.getPlayerPose.bind(scene),
        getPlacementPose: SceneModule.api.getPlacementPose.bind(scene)
    };
    return { scene, input, storageWrites, emitted };
}

test('Flatland projection helpers keep a bounded orthographic canvas', () => {
    assert.equal(normalizeFlatlandViewHeight(''), DEFAULT_FLATLAND_VIEW_HEIGHT);
    assert.equal(normalizeFlatlandViewHeight(-10), MIN_FLATLAND_VIEW_HEIGHT);
    assert.equal(normalizeFlatlandViewHeight(1000), MAX_FLATLAND_VIEW_HEIGHT);
    assert.equal(flatlandYawFromMotion(0, -1, 2), 0);
    assert.equal(flatlandYawFromMotion(1, 0, 2), -Math.PI / 2);
    assert.equal(flatlandYawFromMotion(0, 0, 2), 2);

    const camera = new THREE.OrthographicCamera();
    assert.equal(updateFlatlandCameraProjection(camera, 20, 2), true);
    assert.deepEqual(
        [camera.left, camera.right, camera.top, camera.bottom],
        [-20, 20, 10, -10]
    );
});

test('Flatland enters from first person, pans north-up, zooms, and exits at the anchor', (t) => {
    const previousWindow = globalThis.window;
    globalThis.window = { innerWidth: 1200, innerHeight: 600 };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });

    const input = createInput({ forward: true, up: true });
    const { scene, storageWrites, emitted } = createHarness({ input });
    scene.walkColliders.set('platform', {
        shape: 'box',
        center: { x: 2, y: 1, z: 2 },
        halfSize: { x: 10, y: 1, z: 10 },
        solid: true,
        walkable: true
    });
    const spatialQuaternion = scene.camera.quaternion.clone();

    assert.equal(scene.api.setViewMode('flatland'), 'flatland');
    assert.equal(scene.api.setViewMode('flatland'), 'flatland',
        're-entering the active mode is idempotent');
    assert.equal(scene.api.getViewMode(), 'flatland');
    assert.equal(scene.api.getCameraMode(), 'first');
    assert.equal(scene.navigationCamera, scene.flatlandCamera);
    assert.equal(scene.renderCamera, scene.flatlandCamera);
    assert.deepEqual(scene.api.getPlayerPose().position, { x: 2, y: 2, z: 4 });
    assert.deepEqual(scene.flatlandCamera.position.toArray(), [2, 2 + FLATLAND_CAMERA_ALTITUDE, 4]);
    assert.deepEqual(
        [scene.flatlandCamera.left, scene.flatlandCamera.right,
            scene.flatlandCamera.top, scene.flatlandCamera.bottom],
        [-20, 20, 10, -10]
    );
    assert.deepEqual(storageWrites, [{ key: 'viewMode', value: 'flatland' }]);

    scene.handleInput(0.1);
    assert.equal(scene.flatlandPlayerPosition.x, 2,
        'perspective-camera yaw does not rotate the north-up canvas axes');
    assert.ok(scene.flatlandPlayerPosition.z < 4);
    assert.equal(scene.flatlandPlayerPosition.y, 2,
        'vertical input is suppressed while the avatar follows the walkable floor');
    assert.equal(scene.flatlandCamera.position.z, scene.flatlandPlayerPosition.z);
    assert.equal(input.mouseReads, 1, 'mouse deltas are drained without rotating the camera');

    const beforeZoom = scene.flatlandViewHeight;
    let prevented = 0;
    assert.equal(scene.onCanvasWheel({
        deltaY: 100,
        deltaMode: 0,
        defaultPrevented: false,
        preventDefault: () => { prevented++; }
    }), true);
    assert.ok(scene.flatlandViewHeight > beforeZoom);
    assert.equal(scene.persistScheduled, 1);
    assert.equal(prevented, 1);

    const movedAnchor = scene.flatlandPlayerPosition.clone();
    assert.equal(scene.api.setViewMode('spatial'), 'spatial');
    assert.equal(scene.navigationCamera, scene.camera);
    assert.deepEqual(scene.camera.position.toArray(), [
        movedAnchor.x,
        movedAnchor.y + getFirstPersonCameraHeight(false),
        movedAnchor.z
    ]);
    assert.ok(1 - Math.abs(scene.camera.quaternion.dot(spatialQuaternion)) < 1e-12,
        'the retained spatial look direction survives the top-down view');
    assert.deepEqual(storageWrites.at(-1), { key: 'viewMode', value: 'spatial' });
    assert.deepEqual(emitted.filter(({ event }) => event === 'camera:view-mode-changed'), [
        { event: 'camera:view-mode-changed', payload: { mode: 'flatland' } },
        { event: 'camera:view-mode-changed', payload: { mode: 'spatial' } }
    ]);
    assert.deepEqual(
        emitted.filter(({ event }) => event === 'camera:navigation-changed')
            .map(({ payload }) => payload.reason),
        ['flatland-enter', 'flatland-exit']
    );
});

test('positionless placement follows the grounded Flatland player pose', (t) => {
    const previousWindow = globalThis.window;
    globalThis.window = { innerWidth: 800, innerHeight: 800 };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });

    const { scene } = createHarness();
    scene.api.setViewMode('flatland', { persist: false });
    scene.flatlandPlayerPosition.set(8, 1, -2);
    scene.flatlandPlayerYaw = -Math.PI / 2;
    scene.camera.position.set(-40, 80, 90);

    assert.deepEqual(scene.api.getPlacementPose({ distance: 3, minY: 0.5 }), {
        source: 'flatland-player',
        origin: { x: 8, y: 1, z: -2 },
        direction: { x: 1, y: 0, z: 0 },
        position: { x: 11, y: 1, z: -2 },
        rotation: { x: 0, y: -Math.PI / 2, z: 0 }
    });
});

test('Flatland live state survives the core.scene reload boundary', (t) => {
    const previousWindow = globalThis.window;
    globalThis.window = { innerWidth: 800, innerHeight: 800 };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });

    const { scene } = createHarness();
    scene.api.setViewMode('flatland', { persist: false });
    scene.flatlandViewHeight = 37;
    scene.flatlandPlayerPosition.set(11, 2, -6);
    scene.flatlandPlayerYaw = 0.75;
    scene.walkColliders.set('floor', {
        center: { x: 11, y: 1, z: -6 },
        halfSize: { x: 2, y: 1, z: 2 },
        walkable: true
    });

    const state = SceneModule.onUnload.call(scene, scene.grid, { reloading: true });
    assert.equal(state.viewMode, 'flatland');
    assert.equal(state.flatlandViewHeight, 37);
    assert.deepEqual(state.flatlandPlayerPosition.toArray(), [11, 2, -6]);
    assert.equal(state.flatlandPlayerYaw, 0.75);
    assert.equal(state.cameraMode, 'first');
    assert.equal(state.walkMode, false);
    assert.equal(state.walkColliders.size, 1);
    assert.equal(scene.flatlandCamera, null);
    assert.equal(scene.walkColliders, null);
});

test('Flatland retains an underlying third-person rig and adopts direct spawn teleports', (t) => {
    const previousWindow = globalThis.window;
    globalThis.window = { innerWidth: 800, innerHeight: 800 };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });

    const { scene } = createHarness({ cameraMode: 'third' });
    scene.api.setViewMode('flatland', { persist: false });
    assert.equal(scene.api.getCameraMode(), 'third');
    scene.flatlandPlayerPosition.set(7, 0, -3);
    scene.api.setViewMode('spatial', { persist: false });
    assert.deepEqual(scene.thirdPersonPlayerPosition.toArray(), [7, 0, -3]);
    assert.equal(scene.thirdPersonSyncs, 1);

    scene.api.setViewMode('flatland', { persist: false });
    scene.camera.position.set(-4, 12, 9);
    scene.camera.quaternion.setFromEuler(new THREE.Euler(0, -0.75, 0, 'YXZ'));
    assert.equal(SceneModule.api.resetMovement.call(scene), true);
    assert.deepEqual(scene.api.getPlayerPose().position, { x: -4, y: 0, z: 9 });
    assert.ok(Math.abs(scene.api.getPlayerPose().rotation.y + 0.75) < 1e-9);
});

test('presence uses the Flatland player pose, neutral gaze, and self-avatar policy', () => {
    let viewMode = 'flatland';
    let cameraMode = 'first';
    const pose = {
        position: { x: 8, y: 1.5, z: -2 },
        rotation: { x: 0, y: 0.4, z: 0 }
    };
    const camera = new THREE.PerspectiveCamera();
    camera.rotation.x = -1.2;
    const scene = { camera, api: {
        getViewMode: () => viewMode,
        getCameraMode: () => cameraMode,
        getPlayerPose: () => pose
    } };
    const manager = new PresenceManager({
        modules: { get: (id) => id === 'core.scene' ? scene : null }
    });
    manager.localPresence = {
        position: {},
        rotation: {},
        gaze: { pitch: 1, target: null, entityId: null }
    };

    assert.equal(manager._shouldShowSelfAvatar(), true);
    manager._updateLocalPositionFromCamera();
    assert.deepEqual(manager.localPresence.position, pose.position);
    assert.deepEqual(manager.localPresence.rotation, { y: 0.4 });
    assert.equal(manager.localPresence.gaze.pitch, 0);

    viewMode = 'spatial';
    assert.equal(manager._shouldShowSelfAvatar(), false);
    cameraMode = 'third';
    assert.equal(manager._shouldShowSelfAvatar(), true);
});
