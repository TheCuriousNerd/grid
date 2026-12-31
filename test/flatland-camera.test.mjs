// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import {
    FLATLAND_CAMERA_FACING_BASIS,
    FlatlandPresentationManager,
    FlatlandTransformAdapter,
    normalizeFlatlandPresentationPolicy
} from '../src/core/FlatlandPresentation.js';
import EntitiesModule, { getSpawnFacingRotation } from '../src/modules/core/entities/index.js';
import { applyMediaSpawnOrientation } from '../src/modules/core/files/index.js';
import { PresenceManager } from '../src/modules/core/presence/PresenceManager.js';
import SceneModule, {
    DEFAULT_FLATLAND_VIEW_HEIGHT,
    FLATLAND_CAMERA_ALTITUDE,
    MAX_FLATLAND_VIEW_HEIGHT,
    MIN_FLATLAND_VIEW_HEIGHT,
    flatlandPlacementScaleMultiplier,
    flatlandYawFromMotion,
    getFirstPersonCameraHeight,
    normalizeFlatlandViewHeight,
    prepareFlatlandPlacementData,
    prepareFlatlandPlacementGraph,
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
    'onCanvasWheel',
    'onWindowMouseMove',
    'onWindowMouseUp',
    '_flatlandUnitsPerPixel',
    '_zoomFlatlandAt',
    '_setFlatlandPanCursor',
    '_queueFlatlandPan',
    '_endFlatlandPan'
];

function assertMatrixClose(actual, expected, message = 'matrices should match') {
    assert.equal(actual?.isMatrix4, true);
    assert.equal(expected?.isMatrix4, true);
    for (let index = 0; index < 16; index++) {
        assert.ok(
            Math.abs(actual.elements[index] - expected.elements[index]) <= 1e-10,
            `${message} (element ${index})`
        );
    }
}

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
        getPlacementScaleMultiplier: SceneModule.api.getPlacementScaleMultiplier.bind(scene),
        preparePlacementData: SceneModule.api.preparePlacementData.bind(scene),
        preparePlacementGraph: SceneModule.api.preparePlacementGraph.bind(scene),
        getPlayerPose: SceneModule.api.getPlayerPose.bind(scene),
        setPlayerPosition: SceneModule.api.setPlayerPosition.bind(scene),
        resetMovement: SceneModule.api.resetMovement.bind(scene),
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

test('Flatland placement scale tracks orthographic zoom without mutating source data', () => {
    assert.equal(flatlandPlacementScaleMultiplier(MIN_FLATLAND_VIEW_HEIGHT), 1);
    assert.equal(flatlandPlacementScaleMultiplier(DEFAULT_FLATLAND_VIEW_HEIGHT), 2);
    assert.equal(flatlandPlacementScaleMultiplier(40), 4);
    assert.equal(flatlandPlacementScaleMultiplier(MAX_FLATLAND_VIEW_HEIGHT), 16);

    const data = { position: { x: 2, y: 1, z: 3 }, name: 'Panel' };
    const scaled = prepareFlatlandPlacementData(data, 4);
    assert.deepEqual(scaled.scale, { x: 4, y: 4, z: 4 });
    assert.equal(data.scale, undefined);

    const records = [
        { type: 'core:cube', data: {
            id: 'root',
            position: { x: 10, y: 1, z: 5 },
            scale: { x: 1, y: 2, z: 3 }
        } },
        { type: 'core:cube', data: {
            id: 'child',
            position: { x: 11, y: 2, z: 7 },
            scale: { x: 0.5, y: 0.5, z: 0.5 }
        } }
    ];
    const scaledGraph = prepareFlatlandPlacementGraph(records, 2);
    assert.deepEqual(scaledGraph[0].data.position, { x: 10, y: 1, z: 5 });
    assert.deepEqual(scaledGraph[0].data.scale, { x: 2, y: 4, z: 6 });
    assert.deepEqual(scaledGraph[1].data.position, { x: 12, y: 3, z: 9 });
    assert.deepEqual(scaledGraph[1].data.scale, { x: 1, y: 1, z: 1 });
    assert.deepEqual(records[1].data.position, { x: 11, y: 2, z: 7 });
});

test('Flatland presentation billboards eligible objects without changing shared transforms', () => {
    let active = true;
    const displayed = {
        id: 'image',
        type: 'core:file',
        position: new THREE.Vector3(3, 2, -4),
        rotation: new THREE.Euler(0, Math.PI / 5, 0),
        scale: new THREE.Vector3(2, 1.5, 0.75),
        mesh: new THREE.Mesh(
            new THREE.PlaneGeometry(2, 1),
            new THREE.MeshBasicMaterial({ side: THREE.DoubleSide })
        )
    };
    displayed.mesh.position.copy(displayed.position);
    displayed.mesh.rotation.copy(displayed.rotation);
    displayed.mesh.scale.copy(displayed.scale);
    displayed.mesh.updateMatrix();
    displayed.mesh.updateMatrixWorld(true);

    const ground = {
        id: 'floor',
        type: 'core:plane',
        mesh: new THREE.Mesh(new THREE.PlaneGeometry(10, 10))
    };
    ground.mesh.updateMatrix();
    const baseMatrix = displayed.mesh.matrix.clone();
    const expectedDisplayMatrix = new THREE.Matrix4().compose(
        displayed.position,
        new THREE.Quaternion()
            .setFromAxisAngle(new THREE.Vector3(0, 1, 0), displayed.rotation.y)
            .multiply(new THREE.Quaternion().setFromRotationMatrix(
                FLATLAND_CAMERA_FACING_BASIS
            )),
        displayed.scale
    );
    const authored = {
        position: displayed.position.clone(),
        rotation: displayed.rotation.clone(),
        scale: displayed.scale.clone()
    };
    const manager = new FlatlandPresentationManager({
        getEntities: () => [displayed, ground],
        getPolicy: (entity) => entity === ground ? 'ground' : 'camera-facing',
        isActive: () => active
    });

    assert.equal(manager.applyAll(), 1);
    assertMatrixClose(displayed.mesh.matrix, expectedDisplayMatrix);
    assert.equal(displayed.mesh.matrixAutoUpdate, false);
    assert.deepEqual(displayed.position.toArray(), authored.position.toArray());
    assert.deepEqual(displayed.rotation.toArray(), authored.rotation.toArray());
    assert.deepEqual(displayed.scale.toArray(), authored.scale.toArray());
    assert.deepEqual(ground.mesh.matrix.elements, new THREE.Matrix4().elements,
        'ground policy retains its canonical orientation');

    const camera = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.1, 100);
    camera.up.set(0, 0, -1);
    camera.position.set(3, 20, -4);
    camera.lookAt(3, 2, -4);
    camera.updateMatrixWorld(true);
    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(new THREE.Vector2(0, 0), camera);
    assert.equal(raycaster.intersectObject(displayed.mesh, false).length, 1,
        'raycasting consumes the same presented matrix as rendering');

    assert.equal(manager.restoreAll(), 1);
    assert.deepEqual(displayed.mesh.matrix.elements, baseMatrix.elements);
    assert.equal(displayed.mesh.matrixAutoUpdate, true);
    assert.equal(raycaster.intersectObject(displayed.mesh, false).length, 0,
        'the ordinary vertical plane returns when presentation is removed');

    const alreadyFlatQuaternion = new THREE.Quaternion()
        .setFromAxisAngle(new THREE.Vector3(0, 1, 0), displayed.rotation.y)
        .multiply(new THREE.Quaternion().setFromRotationMatrix(
            FLATLAND_CAMERA_FACING_BASIS
        ));
    displayed.mesh.quaternion.copy(alreadyFlatQuaternion);
    displayed.mesh.updateMatrix();
    const alreadyFlatMatrix = displayed.mesh.matrix.clone();
    assert.equal(manager.applyAll(), 1);
    assertMatrixClose(
        displayed.mesh.matrix,
        alreadyFlatMatrix,
        'an image already authored flat must not receive a second tilt'
    );
    manager.restoreAll();
    assertMatrixClose(displayed.mesh.matrix, alreadyFlatMatrix);

    active = false;
    assert.equal(manager.applyAll(), 0);
    assertMatrixClose(displayed.mesh.matrix, alreadyFlatMatrix,
        'inactive presentation leaves the current canonical transform untouched');
    displayed.mesh.geometry.dispose();
    displayed.mesh.material.dispose();
    ground.mesh.geometry.dispose();
    ground.mesh.material.dispose();
});

test('Flatland presentation policies are bounded and editor suspension restores the object', () => {
    assert.equal(normalizeFlatlandPresentationPolicy('camera-facing'), 'camera-facing');
    assert.equal(normalizeFlatlandPresentationPolicy('untrusted-value'), 'upright');

    const entity = {
        type: 'example:panel',
        mesh: new THREE.Object3D()
    };
    entity.mesh.position.set(1, 2, 3);
    entity.mesh.updateMatrix();
    const base = entity.mesh.matrix.clone();
    const manager = new FlatlandPresentationManager({
        getEntities: () => [entity],
        getPolicy: () => 'upright',
        isActive: () => true
    });

    manager.applyAll();
    assert.notDeepEqual(entity.mesh.matrix.elements, base.elements);
    assert.equal(manager.suspend(entity), true);
    assert.deepEqual(entity.mesh.matrix.elements, base.elements,
        'starting an editor gesture removes the transient basis');
    assert.equal(manager.applyAll(), 0, 'suspended entities stay canonical during editing');
    assert.equal(manager.resume(entity), true);
    assert.notDeepEqual(entity.mesh.matrix.elements, base.elements,
        'finishing the gesture resumes viewer-local presentation');
    manager.destroy();
    assert.deepEqual(entity.mesh.matrix.elements, base.elements);
});

test('Flatland transform proxy maps canvas edits back to canonical state', () => {
    const entity = {
        position: new THREE.Vector3(2, 1, -3),
        rotation: new THREE.Euler(0, Math.PI / 6, 0),
        scale: new THREE.Vector3(2, 3, 0.5)
    };
    const canonicalQuaternion = new THREE.Quaternion().setFromEuler(entity.rotation);
    const presentationMatrix = new THREE.Matrix4().compose(
        entity.position,
        canonicalQuaternion.clone().multiply(
            new THREE.Quaternion().setFromRotationMatrix(FLATLAND_CAMERA_FACING_BASIS)
        ),
        entity.scale
    );
    const adapter = new FlatlandTransformAdapter(entity, presentationMatrix);

    adapter.proxy.position.set(5, -2, 7);
    adapter.proxy.scale.x *= 2;
    adapter.proxy.scale.y *= 0.5;
    const planarTurn = new THREE.Quaternion().setFromAxisAngle(
        new THREE.Vector3(0, 1, 0),
        Math.PI / 4
    );
    adapter.proxy.quaternion.premultiply(planarTurn);
    adapter.apply({ minY: 0 });

    assert.deepEqual(entity.position.toArray(), [5, 0, 7]);
    assertMatrixClose(
        new THREE.Matrix4().makeScale(entity.scale.x, entity.scale.y, entity.scale.z),
        new THREE.Matrix4().makeScale(4, 1.5, 0.5)
    );
    const expectedQuaternion = planarTurn.clone().multiply(canonicalQuaternion);
    assert.ok(1 - Math.abs(
        new THREE.Quaternion().setFromEuler(entity.rotation).dot(expectedQuaternion)
    ) < 1e-12);
    assert.ok(Math.abs(adapter.proxy.position.y) < 1e-12,
        'the planar proxy follows the grounded canonical position');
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
    let restoredPresentations = 0;
    scene.flatlandPresentationManager = {
        restoreAll() {
            restoredPresentations++;
        }
    };
    assert.equal(scene.api.setViewMode('spatial'), 'spatial');
    assert.equal(restoredPresentations, 1,
        'exiting Flatland removes viewer-local object matrices immediately');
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
    scene.flatlandViewHeight = 40;
    scene.camera.position.set(-40, 80, 90);

    assert.equal(scene.api.getPlacementScaleMultiplier(), 4);
    assert.deepEqual(
        scene.api.preparePlacementData({ position: { x: 11, y: 1, z: -2 } }).scale,
        { x: 4, y: 4, z: 4 }
    );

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

    scene._cancelLeftCameraDrag = SceneModule._cancelLeftCameraDrag.bind(scene);
    scene.spatialPlayerYaw = -0.4;
    const state = SceneModule.onUnload.call(scene, scene.grid, { reloading: true });
    assert.equal(state.spatialPlayerYaw, -0.4);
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

for (const cameraMode of ['first', 'third']) {
    test(`Flatland XYZ edits retain the grounded anchor and facing over the ${cameraMode}-person camera`, () => {
        const { scene } = createHarness({ cameraMode });
        scene.api.setViewMode('flatland', { persist: false });
        scene.flatlandPlayerYaw = -1.2;
        scene.flatlandViewHeight = 40;
        scene.walkColliders.set('destination-platform', {
            center: { x: 17, y: 1, z: -11 },
            halfSize: { x: 2, y: 1, z: 2 },
            walkable: true
        });
        const retainedCameraPosition = scene.camera.position.clone();
        const retainedCameraQuaternion = scene.camera.quaternion.clone();
        scene.velocity.set(2, 3, 4);
        scene.walkVerticalVelocity = 5;
        let tapResets = 0;
        scene._resetWalkTapGesture = () => tapResets++;

        assert.equal(scene.api.setPlayerPosition({ x: 17, y: 3, z: -11 }), true);
        assert.deepEqual(scene.api.getPlayerPose(), {
            position: { x: 17, y: 2, z: -11 },
            rotation: { x: 0, y: -1.2, z: 0 }
        });
        assert.deepEqual(scene.flatlandCamera.position.toArray(), [17, 2 + FLATLAND_CAMERA_ALTITUDE, -11]);
        assert.equal(scene.flatlandViewHeight, 40);
        assert.deepEqual(scene.camera.position, retainedCameraPosition);
        assert.deepEqual(scene.camera.quaternion.toArray(), retainedCameraQuaternion.toArray());
        assert.deepEqual(scene.velocity.toArray(), [0, 0, 0]);
        assert.equal(scene.walkVerticalVelocity, 0);
        assert.equal(tapResets, 1);

        scene.handleInput(1 / 60);
        assert.deepEqual(scene.api.getPlayerPose().position, { x: 17, y: 2, z: -11 });
    });
}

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
    assert.equal(manager._shouldShowSelfAvatar(), true, 'first-person user keeps its attachment root');
    cameraMode = 'third';
    assert.equal(manager._shouldShowSelfAvatar(), true);
});

test('Flatland uses a well-conditioned orientation for small tilt and preserves intentional turns', () => {
    const entity = { id: 'tilted', mesh: new THREE.Object3D() };
    const manager = new FlatlandPresentationManager({
        getEntities: () => [entity], getPolicy: () => 'camera-facing', isActive: () => true
    });
    for (const pitch of [-0.03, 0, 0.03]) {
        for (const yaw of [0, 0.2, -0.7]) {
            entity.mesh.quaternion.copy(new THREE.Quaternion()
                .setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw)
                .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), pitch)));
            entity.mesh.updateMatrix();
            const base = entity.mesh.matrix.clone();
            manager.applyAll();
            const expected = new THREE.Matrix4().makeRotationY(yaw)
                .multiply(FLATLAND_CAMERA_FACING_BASIS);
            assertMatrixClose(entity.mesh.matrix, expected);
            manager.restoreAll();
            assertMatrixClose(entity.mesh.matrix, base);
        }
    }
    manager.destroy();
});

test('Flatland depth bands order world anchors independently of height, type, rotation and enumeration', () => {
    const north = { id: 'a-north', mesh: new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()) };
    const south = { id: 'z-south', mesh: new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshBasicMaterial({ transparent: true })) };
    north.mesh.position.set(0, 100, -2); south.mesh.position.set(0, 1, 2);
    south.mesh.renderOrder = -1;
    const source = south.mesh.material;
    let entities = [south, north];
    let active = true;
    const manager = new FlatlandPresentationManager({ getEntities: () => entities, getPolicy: () => 'canonical', isActive: () => active });
    manager.applyAll();
    const compile = mesh => {
        const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.basic.vertexShader, fragmentShader: THREE.ShaderLib.basic.fragmentShader };
        mesh.material.onBeforeCompile(shader, {});
        assert.match(shader.vertexShader, /atan\(relativeDepth/);
        return shader.uniforms.gridFlatlandBand.value;
    };
    const nb = compile(north.mesh), sb = compile(south.mesh);
    assert.ok(sb.x + sb.y < nb.x - nb.y, 'whole southern band is closer than the northern band');
    const floorDepth = -1 + 2 * (250 - 0.1) / (25000 - 0.1);
    assert.ok(nb.x + nb.y < floorDepth, 'even the northern object is ahead of the world floor');
    assert.notEqual(south.mesh.material, source);
    assert.equal(source.transparent, true);
    assert.deepEqual(north.mesh.position.toArray(), [0, 100, -2]);
    const hitN = {object: north.mesh, distance: 1}, hitS = {object:south.mesh, distance:100};
    north.mesh.userData.entityId=north.id; south.mesh.userData.entityId=south.id;
    assert.deepEqual(manager.depth.sortIntersections([hitN,hitS]),[hitS,hitN]);
    manager.restoreAll();
    assert.equal(south.mesh.material, source);
    assert.equal(south.mesh.renderOrder, -1);
    north.mesh.position.z = south.mesh.position.z;
    north.mesh.rotation.y = .4;
    entities = [north,south]; manager.applyAll();
    assert.ok(compile(south.mesh).x < compile(north.mesh).x, 'ID determines exact-Z ties');
    entities.reverse(); manager.applyAll();
    assert.ok(compile(south.mesh).x < compile(north.mesh).x, 'enumeration cannot change ties');
    active=false;manager.applyAll();
    assert.equal(south.mesh.material, source);
    manager.destroy();
    for (const entity of entities) {entity.mesh.geometry.dispose();entity.mesh.material.dispose();}
});

test('Flatland depth wraps custom shader main and retains live uniforms without changing source hooks', () => {
    const color = { value: new THREE.Color('red') };
    const material = new THREE.ShaderMaterial({uniforms:{color}, vertexShader:'void main(void) { gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }', fragmentShader:'void main() { gl_FragColor=vec4(1.0); }'});
    let inheritedCompiles = 0;
    material.onBeforeCompile = () => inheritedCompiles++;
    const entity = {id:'custom', mesh:new THREE.Mesh(new THREE.BoxGeometry(),material)};
    const manager = new FlatlandPresentationManager({getEntities:()=>[entity],getPolicy:()=>'canonical',isActive:()=>true});
    manager.applyAll();
    const clone = entity.mesh.material;
    const shader={uniforms:clone.uniforms,vertexShader:clone.vertexShader,fragmentShader:clone.fragmentShader};
    clone.onBeforeCompile(shader,{});
    assert.equal(inheritedCompiles,1);
    assert.match(shader.vertexShader,/void gridFlatlandOriginalMain\(\)/);
    assert.equal((shader.vertexShader.match(/void main\(/g)||[]).length,1);
    assert.equal(shader.uniforms.color,color);
    assert.equal(material.uniforms.gridFlatlandBand,undefined);
    manager.restoreAll();
    let disposed=0;clone.addEventListener('dispose',()=>disposed++);
    manager.applyAll();manager.destroy();
    assert.equal(disposed,1);
    assert.equal(entity.mesh.material,material);
    entity.mesh.geometry.dispose();material.dispose();
});

test('3D auto-facing image yaw stays visible in Flatland and survives serialized view roundtrips', () => {
    const position = { x: 1, y: 2, z: 3 };
    const rotation = getSpawnFacingRotation({ position: { x: 8, y: 2, z: 9 } }, position);
    assert.ok(Math.abs(rotation.y) > .1);
    const saved = JSON.parse(JSON.stringify({ name: 'image.png', position, rotation }));
    assert.equal(applyMediaSpawnOrientation(saved, 'core:file', { viewMode: 'flatland' }), saved);
    const entity = {
        id: 'spatial-image', position: new THREE.Vector3(...Object.values(saved.position)),
        rotation: new THREE.Euler(saved.rotation.x, saved.rotation.y, saved.rotation.z),
        scale: new THREE.Vector3(1, 1, 1), mesh: new THREE.Object3D()
    };
    entity.mesh.position.copy(entity.position);
    entity.mesh.rotation.copy(entity.rotation);
    entity.mesh.updateMatrix();
    const canonical = entity.mesh.matrix.clone();
    const manager = new FlatlandPresentationManager({
        getEntities: () => [entity], getPolicy: () => 'camera-facing', isActive: () => true
    });
    const expected = new THREE.Matrix4().compose(entity.position,
        new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), rotation.y)
            .multiply(new THREE.Quaternion().setFromRotationMatrix(FLATLAND_CAMERA_FACING_BASIS)), entity.scale);
    for (let roundtrip = 0; roundtrip < 2; roundtrip++) {
        manager.applyAll();
        assertMatrixClose(entity.mesh.matrix, expected);
        assert.equal(entity.rotation.y, rotation.y);
        manager.restoreAll();
        assertMatrixClose(entity.mesh.matrix, canonical);
        assert.deepEqual(JSON.parse(JSON.stringify(saved)).rotation, rotation);
    }
});

test('model-relative depth retains centimetre self-occlusion precision in crowded Flatland', () => {
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 25000);
    camera.position.set(0, 250, 0);
    camera.up.set(0, 0, -1);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();
    const root = new THREE.Group();
    for (const height of [0.01, 0]) {
        const mesh = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshBasicMaterial());
        mesh.rotation.x = -Math.PI / 2;
        mesh.position.y = height;
        root.add(mesh);
    }
    const entities = [{ id: 'model', mesh: root }, ...Array.from({ length: 199 }, (_, i) => {
        const mesh = new THREE.Object3D(); mesh.position.z = -10 - i;
        return { id: `offscreen-${i}`, mesh };
    })];
    const manager = new FlatlandPresentationManager({ getEntities: () => entities,
        getPolicy: () => 'canonical', isActive: () => true, getCamera: () => camera });
    manager.applyAll();
    const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.basic.vertexShader, fragmentShader: THREE.ShaderLib.basic.fragmentShader };
    root.children[0].material.onBeforeCompile(shader, {});
    const band = shader.uniforms.gridFlatlandBand.value;
    const ndc = eye => -1 + 2 * (eye - camera.near) / (camera.far - camera.near);
    // Approximate actual float shader math and 24-bit depth-buffer storage.
    const stored = eye => Math.round((Math.fround(band.x) + Math.fround(band.y)
        * (2 / Math.PI) * Math.atan((Math.fround(ndc(eye)) - Math.fround(band.z))
            / Math.fround(band.w)) + 1) * 0.5 * (2 ** 24 - 1));
    assert.ok(stored(249.99) < stored(250), 'front and internal mesh must not quantize to equal depths');
    manager.destroy();
    for (const mesh of root.children) { mesh.geometry.dispose(); mesh.material.dispose(); }
});

test('depth presentation preserves skinned material arrays, alpha flags and intra-model queues across reloads', () => {
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, .1, 25000);
    camera.position.z = 250; camera.updateMatrixWorld();
    const opaque = new THREE.MeshBasicMaterial();
    const cutout = new THREE.MeshBasicMaterial({ alphaTest: .5 });
    const blend = new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, opacity: .5 });
    const root = new THREE.Group();
    const skin = new THREE.SkinnedMesh(new THREE.BoxGeometry(), [opaque, cutout]);
    const bone = new THREE.Bone();skin.add(bone);
    const count = skin.geometry.attributes.position.count;
    skin.geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(count * 4), 4));
    const weights = new Float32Array(count * 4);for(let i=0;i<count;i++) weights[i*4]=1;
    skin.geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weights,4));
    skin.bind(new THREE.Skeleton([bone]));
    skin.renderOrder = -10;
    const alpha = new THREE.Mesh(new THREE.BoxGeometry(), blend);alpha.renderOrder = 10;
    root.add(skin, alpha);
    const original = skin.material;
    const entity = { id: 'skin', mesh: root };
    for (let reload = 0; reload < 3; reload++) {
        const manager = new FlatlandPresentationManager({ getEntities: () => [entity],
            getPolicy: () => 'canonical', isActive: () => true, getCamera: () => camera });
        manager.applyAll();
        assert.ok(skin.renderOrder < alpha.renderOrder);
        assert.equal(skin.material[1].alphaTest, .5);
        assert.equal(alpha.material.transparent, true);
        assert.equal(alpha.material.depthWrite, false);
        const clones = [ ...skin.material, alpha.material ];let disposed = 0;
        for(const material of clones) material.addEventListener('dispose',()=>disposed++);
        manager.restoreAll();
        assert.equal(skin.material, original);assert.equal(alpha.material, blend);
        assert.equal(skin.renderOrder,-10);assert.equal(alpha.renderOrder,10);
        manager.applyAll();assert.equal(manager.depth.materials.size,3);
        manager.destroy();assert.equal(disposed,3);assert.equal(manager.depth.materials.size,0);
        assert.equal(skin.material,original);
    }
    skin.skeleton.dispose();skin.geometry.dispose();alpha.geometry.dispose();
    opaque.dispose();cutout.dispose();blend.dispose();
});

test('Flatland drags the canvas with the cursor and zooms toward it', (t) => {
    const previousWindow = globalThis.window;
    // 600px tall at the default 20-unit view: thirty pixels per world unit.
    globalThis.window = { innerWidth: 1200, innerHeight: 600 };
    const previousDocument = globalThis.document;
    globalThis.document = { pointerLockElement: null };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });
    const { scene } = createHarness();
    const canvas = { style: { cursor: 'crosshair' } };
    scene.renderer = { domElement: canvas };
    let rightCamera = true;
    const ui = { api: { isRightDragCameraEnabled: () => rightCamera } };
    const get = scene.grid.modules.get;
    scene.grid.modules.get = (id) => id === 'core.ui' ? ui : get(id);
    scene.api.setViewMode('flatland');
    const start = scene.flatlandPlayerPosition.clone();
    const close = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-9, message);

    // Right-drag arms after the click-jitter threshold, then pans 1:1.
    scene.rightDown = { travel: 0, moved: false };
    scene.onWindowMouseMove({ movementX: 6, movementY: 0, target: canvas });
    assert.equal(scene.rightDown.moved, true);
    scene.onWindowMouseMove({ movementX: 30, movementY: 60, target: canvas });
    assert.equal(canvas.style.cursor, 'grabbing');
    scene.handleInput(0);
    close(scene.flatlandPlayerPosition.x, start.x - 1, 'dragging right moves the view left');
    close(scene.flatlandPlayerPosition.z, start.z - 2, 'dragging down moves the view north');
    close(scene.flatlandCamera.position.x, scene.flatlandPlayerPosition.x, 'the camera follows the anchor');
    scene.onWindowMouseUp({ button: 2, target: {} });
    assert.equal(canvas.style.cursor, 'crosshair', 'the previous cursor returns');

    // With camera drag off the right button belongs to its tool.
    rightCamera = false;
    scene.rightDown = { travel: 0, moved: true };
    scene.onWindowMouseMove({ movementX: 90, movementY: 90, target: canvas });
    const parked = scene.flatlandPlayerPosition.clone();
    scene.handleInput(0);
    assert.deepEqual(scene.flatlandPlayerPosition.toArray(), parked.toArray());
    scene.rightDown = null;

    // Middle-drag pans until the button is released.
    scene.middlePanDown = true;
    scene.onWindowMouseMove({ movementX: -30, movementY: 0, buttons: 4, target: canvas });
    scene.handleInput(0);
    close(scene.flatlandPlayerPosition.x, parked.x + 1);
    scene.onWindowMouseUp({ button: 1, target: canvas });
    assert.equal(scene.middlePanDown, false);
    scene.onWindowMouseMove({ movementX: -30, movementY: 0, buttons: 0, target: canvas });
    scene.handleInput(0);
    close(scene.flatlandPlayerPosition.x, parked.x + 1, 'a released button stops panning');

    // Zoom keeps the world point under the cursor fixed on screen.
    const worldAt = (clientX, clientY) => {
        const scale = scene.flatlandViewHeight / 600;
        return [scene.flatlandPlayerPosition.x + (clientX - 600) * scale,
            scene.flatlandPlayerPosition.z + (clientY - 300) * scale];
    };
    const before = worldAt(900, 150);
    scene.onCanvasWheel({ deltaY: -200, deltaMode: 0, clientX: 900, clientY: 150, preventDefault() {} });
    assert.ok(scene.flatlandViewHeight < DEFAULT_FLATLAND_VIEW_HEIGHT);
    const after = worldAt(900, 150);
    close(after[0], before[0], 'cursor X stays put');
    close(after[1], before[1], 'cursor Z stays put');

    // A suspended navigation rig keeps its anchor; only the zoom changes.
    let suspended = true;
    scene.cameraDirector = { isNavigationSuspended: () => suspended };
    const held = scene.flatlandPlayerPosition.clone();
    const heldHeight = scene.flatlandViewHeight;
    scene.onCanvasWheel({ deltaY: -200, deltaMode: 0, clientX: 900, clientY: 150, preventDefault() {} });
    assert.ok(scene.flatlandViewHeight < heldHeight);
    assert.deepEqual(scene.flatlandPlayerPosition.toArray(), held.toArray());
    suspended = false;

    // At the zoom limit nothing changes, so the canvas must not slide.
    scene.api.setFlatlandViewHeight(MIN_FLATLAND_VIEW_HEIGHT, { persist: false });
    const limit = scene.flatlandPlayerPosition.clone();
    scene.onCanvasWheel({ deltaY: -200, deltaMode: 0, clientX: 900, clientY: 150, preventDefault() {} });
    assert.deepEqual(scene.flatlandPlayerPosition.toArray(), limit.toArray());
});

test('Flatland applies touch canvas drags and pinches from core.input', (t) => {
    const previousWindow = globalThis.window;
    globalThis.window = { innerWidth: 1200, innerHeight: 600 };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });
    const input = createInput();
    let pending = null;
    input.consumeCanvasGesture = () => {
        const gesture = pending;
        pending = null;
        return gesture;
    };
    const { scene } = createHarness({ input });
    scene.api.setViewMode('flatland');
    const start = scene.flatlandPlayerPosition.clone();
    const close = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-9, message);

    // Thirty pixels per world unit: the canvas follows the finger.
    pending = { panX: 60, panY: -30, scale: 1, centerX: null, centerY: null };
    scene.handleInput(0);
    close(scene.flatlandPlayerPosition.x, start.x - 2);
    close(scene.flatlandPlayerPosition.z, start.z + 1);

    // A pinch keeps the world point under the fingers' midpoint in place.
    const worldAt = (clientX, clientY) => {
        const scale = scene.flatlandViewHeight / 600;
        return [scene.flatlandPlayerPosition.x + (clientX - 600) * scale,
            scene.flatlandPlayerPosition.z + (clientY - 300) * scale];
    };
    const before = worldAt(900, 450);
    pending = { panX: 0, panY: 0, scale: 0.5, centerX: 900, centerY: 450 };
    scene.handleInput(0);
    close(scene.flatlandViewHeight, DEFAULT_FLATLAND_VIEW_HEIGHT / 2);
    const after = worldAt(900, 450);
    close(after[0], before[0]);
    close(after[1], before[1]);

    // Nothing queued leaves the view alone.
    const parked = scene.flatlandPlayerPosition.clone();
    scene.handleInput(0);
    assert.deepEqual(scene.flatlandPlayerPosition.toArray(), parked.toArray());
});

test('Flatland order overrides Z for both rendering and picking without changing opacity or height', () => {
    const object = (id,z,order) => {
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshBasicMaterial({transparent:true,opacity:0.6}));
        mesh.position.set(0,z*2,z);
        mesh.userData.entityId = id;
        return {id,mesh,data:{flatlandOrder:order}};
    };
    const items = [object('bottom',20,-1),object('auto',10,undefined),object('invalid',12,99),
        object('top north',-20,1),object('top south',-10,1)];
    const manager = new FlatlandPresentationManager({
        getEntities:()=>[...items].reverse(),getPolicy:()=> 'canonical',isActive:()=>true
    });
    const sources = items.map(item=>item.mesh.material);
    const check = expected => {
        manager.applyAll();
        const hits = items.map(({mesh},distance)=>({object:mesh,distance}));
        assert.deepEqual(manager.depth.sortIntersections(hits).map(hit=>hit.object.userData.entityId),expected);
        assert.deepEqual([...items].sort((a,b)=>b.mesh.renderOrder-a.mesh.renderOrder).map(e=>e.id),expected);
        for (const {mesh} of items) {
            assert.equal(mesh.position.y,mesh.position.z*2);
            assert.equal(mesh.material.opacity,0.6);
        }
    };
    check(['top south','top north','invalid','auto','bottom']);
    for (const item of items) delete item.data.flatlandOrder;
    check(['bottom','invalid','auto','top south','top north']);
    manager.destroy();
    items.forEach(({mesh},i)=>assert.equal(mesh.material,sources[i]));
});

test('Flatland model views preserve image matrices, anchors, depth order and the original 3D pose', () => {
    let view = 'front';
    const objects = ['core:file','core:file','core:cube','core:window','core:stroke','core:group'].map((type,i)=>{
        const mesh = new THREE.Group();
        mesh.position.set(i,2,-i);
        mesh.scale.set(1,2,3);
        mesh.updateMatrix();
        return {type,id:String(i),data:{},mesh};
    });
    const [model,image,cube,panel,ink,group] = objects;
    model.modelGroup = new THREE.Group();
    model._modelLoaded = true;
    group.data.components = [{type:'model',enabled:true}];
    const manager = new FlatlandPresentationManager({
        getEntities:()=>objects, getModelView:()=>view, isActive:()=>true,
        getPolicy:e=>e===group || e===ink ? 'canonical' : e===cube ? 'upright' : 'camera-facing'
    });
    const original = objects.map(e=>e.mesh.matrix.clone());
    manager.applyAll();
    const front = objects.map(e=>e.mesh.matrix.clone());
    const ranks = [...manager.depth.ranks];
    for (view of ['top','isometric']) {
        manager.applyAll();
        assert.deepEqual([...manager.depth.ranks],ranks);
        for (const e of [image,panel,ink]) assertMatrixClose(e.mesh.matrix,front[e.id]);
        for (const e of [model,cube,group]) {
            const matrix = e.mesh.matrix;
            assert.deepEqual(new THREE.Vector3().setFromMatrixPosition(matrix),e.mesh.position);
            if (view === 'top') assertMatrixClose(matrix,original[e.id]);
            else {
                for (const axis of [0,1,2]) {
                    const direction = new THREE.Vector3().setFromMatrixColumn(matrix,axis).normalize();
                    assert.ok(Math.abs(direction.y-1/Math.sqrt(3)) < 1e-8);
                }
            }
        }
    }
    model.modelGroup.visible = false;
    manager.applyAll();
    assertMatrixClose(model.mesh.matrix,front[0]);
    manager.destroy();
    for (const e of objects) assertMatrixClose(e.mesh.matrix,original[e.id]);
});

test('Flatland defaults to isometric for models and honors a saved Front view', () => {
    const cube = {type:'core:cube'};
    const base = new THREE.Matrix4();
    const automatic = new FlatlandPresentationManager({isActive:()=>true});
    const front = new FlatlandPresentationManager({isActive:()=>true,getModelView:()=> 'front'});
    const axis = new THREE.Vector3().setFromMatrixColumn(automatic.compose(cube,base), 0);
    assert.ok(Math.abs(axis.y - 1/Math.sqrt(3)) < 1e-8);
    assertMatrixClose(front.compose(cube,base), FLATLAND_CAMERA_FACING_BASIS);
});

test('model view selection persists locally and emits only on a valid change', () => {
    const writes = [], events = [];
    const scene = {flatlandModelView:'front',grid:{
        storage:{set:(...args)=>writes.push(args)},modules:{emit:(...args)=>events.push(args)}
    }};
    const set = view => SceneModule.api.setFlatlandModelView.call(scene,view);
    assert.equal(set('top'),true);
    assert.equal(set('top'),false);
    assert.equal(set('unknown'),false);
    assert.equal(SceneModule.api.getFlatlandModelView.call(scene),'top');
    assert.deepEqual(writes,[['flatlandModelView','top']]);
    assert.deepEqual(events,[['camera:flatland-model-view-changed',{view:'top'}]]);
});

test('Ground assembly picks visible tiles across model views and respects explicit order (#505)', () => {
    const registry = {types:new Map([['core:group',{flatlandPresentation:'canonical'}]])};
    const policy = e => EntitiesModule.api.getFlatlandPresentationPolicy.call(registry,e);
    const part = (id,x,y,z,width,depth,component) => {
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshBasicMaterial());
        mesh.position.set(x,y,z);
        mesh.scale.set(width,0.5,depth);
        mesh.userData.entityId = id;
        mesh.updateMatrixWorld();
        return {id,mesh,type:component ? 'core:group' : 'core:cube',data:{
            flatlandPresentation:'ground',components:component ? [{type:component}] : []
        }};
    };
    const base = part('base',18,0.25,0.25,6,4);
    const left = part('orange',17,0.75,0,2,3,'model');
    const right = part('green',19,0.75,0,2,3,'mesh-renderer');
    const parts = [base,left,right];
    const original = parts.map(e=>e.mesh.matrix.clone());
    assert.equal(policy('core:group'),'canonical');
    assert.equal(policy({type:'core:cube',data:{flatlandPresentation:'canonical'}}),'upright');
    let view;
    const manager = new FlatlandPresentationManager({
        getEntities:()=>parts,getModelView:()=>view,isActive:()=>true,getPolicy:policy
    });
    const pick = x => {
        const ray = new THREE.Raycaster(new THREE.Vector3(x,250,0),new THREE.Vector3(0,-1,0));
        return manager.depth.sortIntersections(ray.intersectObjects(parts.map(e=>e.mesh)))[0].object;
    };
    for (view of ['front','top','isometric']) {
        manager.applyAll();
        assert.equal(manager.depth.ranks.size,0);
        assert.equal(pick(17),left.mesh);
        assert.equal(pick(19),right.mesh);
        assert.equal(pick(20.5),base.mesh);
    }
    base.data.flatlandOrder = 1;
    manager.applyAll();
    assert.equal(pick(17),base.mesh);
    delete base.data.flatlandOrder;
    left.data.flatlandOrder = -1;
    manager.applyAll();
    assert.equal(pick(17),base.mesh);
    assert.equal(pick(19),right.mesh);
    delete left.data.flatlandOrder;
    manager.applyAll();
    assert.equal(pick(17),left.mesh);
    manager.destroy();
    parts.forEach((e,i)=>assertMatrixClose(e.mesh.matrix,original[i]));
});

test('isometric quarter turns wrap, preserve authored yaw and anchor, and stay viewer-local', () => {
    const writes = [];
    const scene = {flatlandModelView:'isometric',flatlandIsometricTurn:0,grid:{
        storage:{set:(...args)=>writes.push(args)},modules:{emit(){}}
    }};
    const turn = n => SceneModule.api.rotateFlatlandIsometric.call(scene,n);
    const manager = new FlatlandPresentationManager({
        isActive:()=>true,getIsometricTurn:()=>scene.flatlandIsometricTurn
    });
    const base = new THREE.Matrix4().makeRotationY(0.37).setPosition(11,2,3);
    const compose = () => manager.compose({type:'core:cube'},base);
    const first = compose();
    assert.equal(turn(0.5),false);
    for (let i=1;i<=4;i++) {
        assert.equal(turn(1),true);
        assertMatrixClose(compose(),first.clone().multiply(new THREE.Matrix4().makeRotationY(i*Math.PI/2)));
    }
    assert.equal(turn(-1),true);
    assert.deepEqual(writes.at(-1),['flatlandIsometricTurn',3]);
    scene.flatlandModelView = 'top';
    assert.equal(turn(1),false);
});
