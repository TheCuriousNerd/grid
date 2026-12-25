// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import SceneModule, {
    createSceneGridGeometry,
    createSceneGridFloorMaterials,
    createSceneGridLineMaterial,
    createFlatlandBackgroundSurface,
    createLiveEquirectangularBackground,
    DEFAULT_SCENE_BACKGROUND_COLOR,
    DEFAULT_SCENE_GRID,
    DEFAULT_SCENE_LIGHTING,
    FLATLAND_SKYBOX_DEPTH,
    FLATLAND_SKYBOX_IMAGE_HEIGHT,
    FLATLAND_SKYBOX_SIZE,
    flatlandBackgroundTextureAspect,
    getFirstPersonCameraHeight,
    getSceneMovementSettings,
    normalizeSceneColor,
    normalizeSceneGrid,
    normalizeSceneLighting,
    resolveWalkRuntimeState,
    syncSceneBackgroundPresentation,
    updateFlatlandBackgroundSurface,
    updateLiveEquirectangularBackgroundTransform,
    WALK_GRAVITY,
    WALK_JUMP_SPEED,
    WALK_MAX_PHYSICS_DELTA
} from '../src/modules/core/scene/index.js';

import { SpaceSpawnPointComponentRuntime } from '../src/modules/core/components/builtins/SpaceSpawnPointComponent.js';

const WALK_CAMERA_HEIGHT = getFirstPersonCameraHeight(true);

function createHarness() {
    const lighting = normalizeSceneLighting();
    const hemisphereLight = new THREE.HemisphereLight(
        lighting.hemisphereSkyColor,
        lighting.hemisphereGroundColor,
        lighting.hemisphereIntensity
    );
    const directionalLight = new THREE.DirectionalLight(
        lighting.directionalColor,
        lighting.directionalIntensity
    );
    directionalLight.position.set(
        lighting.directionalPosition.x,
        lighting.directionalPosition.y,
        lighting.directionalPosition.z
    );
    const gridHelper = new THREE.LineSegments(
        createSceneGridGeometry(DEFAULT_SCENE_GRID),
        createSceneGridLineMaterial()
    );
    const floorGeometry = new THREE.PlaneGeometry(
        DEFAULT_SCENE_GRID.size,
        DEFAULT_SCENE_GRID.size
    );
    const floorMaterials = createSceneGridFloorMaterials();
    const gridFloorBackground = new THREE.Mesh(floorGeometry, floorMaterials.background);
    const gridFloorTexture = new THREE.Mesh(floorGeometry, floorMaterials.texture);
    const shadowCatcher = new THREE.Mesh(floorGeometry, new THREE.ShadowMaterial());
    gridFloorBackground.visible = false;
    gridFloorTexture.visible = false;
    const liveEquirectangularBackground = createLiveEquirectangularBackground();
    const flatlandBackgroundSurface = createFlatlandBackgroundSurface();
    const renderer = {
        clearColor: new THREE.Color(DEFAULT_SCENE_BACKGROUND_COLOR),
        clearAlpha: 1,
        setClearColor(color, alpha = 1) {
            this.clearColor.set(color);
            this.clearAlpha = alpha;
        },
        getClearColor(target) { return target.copy(this.clearColor); },
        getClearAlpha() { return this.clearAlpha; }
    };
    return {
        scene: new THREE.Scene(),
        renderer,
        hemisphereLight,
        directionalLight,
        gridHelper,
        gridFloorGeometry: floorGeometry,
        gridFloorBackground,
        gridFloorTexture,
        shadowCatcher,
        _cancelLeftCameraDrag() {},
        liveEquirectangularBackground,
        flatlandBackgroundSurface,
        viewMode: 'spatial',
        _gridLineGeometryKey: `${DEFAULT_SCENE_GRID.size}:${DEFAULT_SCENE_GRID.tileCount}:${DEFAULT_SCENE_GRID.circular}`,
        _gridFloorGeometryKey: `${DEFAULT_SCENE_GRID.size}:false`,
        _lightingOwner: null,
        _backgroundOwner: null,
        _backgroundTexture: null,
        _backgroundLive: false,
        _backgroundColor: { rgb: DEFAULT_SCENE_BACKGROUND_COLOR, alpha: 1 },
        _gridOwner: null
    };
}

function colorHex(color) {
    return `#${color.getHexString()}`;
}

function gridVertexColor(gridHelper, index) {
    return colorHex(new THREE.Color().fromBufferAttribute(
        gridHelper.geometry.getAttribute('color'),
        index
    ));
}

function gridVertexAlpha(gridHelper, index) {
    return gridHelper.geometry.getAttribute('alpha').getX(index);
}

function createWalkHarness({ walkMode = false, y = WALK_CAMERA_HEIGHT } = {}) {
    const keys = {
        forward: false,
        backward: false,
        left: false,
        right: false,
        up: false,
        down: false,
        sprint: false,
        rotateLeft: false,
        rotateRight: false
    };
    const actionListeners = new Map();
    const suppressedKeyDownListeners = new Set();
    const inputApi = {
        on(action, handler) {
            if (!actionListeners.has(action)) actionListeners.set(action, new Set());
            actionListeners.get(action).add(handler);
        },
        off(action, handler) {
            actionListeners.get(action)?.delete(handler);
        },
        onSuppressedKeyDown(handler) {
            suppressedKeyDownListeners.add(handler);
        },
        offSuppressedKeyDown(handler) {
            suppressedKeyDownListeners.delete(handler);
        }
    };
    const input = {
        api: inputApi,
        getKeys: () => keys,
        getMouseDelta: () => ({ x: 0, y: 0 })
    };
    const storageWrites = [];
    const emitted = [];
    const modules = new Map([
        ['core.input', input],
        ['core.storage', { api: {
            setUserSetting: (key, value) => storageWrites.push({ key, value })
        } }]
    ]);
    const grid = { modules: {
        has: (id) => modules.has(id),
        get: (id) => modules.get(id) || null,
        emit: (event, payload) => emitted.push({ event, payload })
    } };
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(0, y, 0);
    camera.updateMatrixWorld(true);
    const scene = {
        grid,
        camera,
        cameraMode: 'first',
        thirdPersonDistance: 4,
        walkMode,
        _preferredWalkMode: walkMode,
        walkGrounded: walkMode && y === WALK_CAMERA_HEIGHT,
        walkVerticalVelocity: 0,
        velocity: new THREE.Vector3(),
        moveSpeed: 6,
        sprintMultiplier: 2.5,
        rotateSpeed: 1.5,
        lookSpeed: 0.005,
        freeLookDelta: { x: 0, y: 0 },
        _lastWalkUpTapAt: null,
        _lastWalkUpTapCode: null,
        _walkSettingTouched: false,
        _restoringWalkPreference: false,
        // This focused harness exercises the legacy fallback used when the
        // optional core.physics bridge is unavailable.
        _moveWalkWithPhysics: () => false
    };
    scene._resetWalkTapGesture = SceneModule._resetWalkTapGesture.bind(scene);
    scene._updateWalkVertical = SceneModule._updateWalkVertical.bind(scene);
    scene._onWalkUpAction = SceneModule._onWalkUpAction.bind(scene);
    scene.api = {
        getWalkMode: SceneModule.api.getWalkMode.bind(scene),
        setWalkMode: SceneModule.api.setWalkMode.bind(scene),
        toggleWalkMode: SceneModule.api.toggleWalkMode.bind(scene),
        resetMovement: SceneModule.api.resetMovement.bind(scene),
        getPlayerPose: SceneModule.api.getPlayerPose.bind(scene)
    };
    return {
        scene,
        keys,
        inputApi,
        actionListeners,
        suppressedKeyDownListeners,
        storageWrites,
        emitted,
        handleInput: (deltaTime) => SceneModule.handleInput.call(scene, deltaTime)
    };
}

test('scene environment defaults preserve the legacy background and lights', () => {
    assert.equal(DEFAULT_SCENE_BACKGROUND_COLOR, '#111111');
    assert.deepEqual(DEFAULT_SCENE_LIGHTING, {
        hemisphereSkyColor: '#dde4ff',
        hemisphereGroundColor: '#30302a',
        hemisphereIntensity: 0.9,
        directionalColor: '#ffffff',
        directionalIntensity: 1.6,
        directionalPosition: { x: 8, y: 14, z: 6 }
    });
    assert.deepEqual(normalizeSceneLighting(), DEFAULT_SCENE_LIGHTING);
    assert.deepEqual(DEFAULT_SCENE_GRID, {
        floorEnabled: true, infinite: false,
        showGrid: true,
        centerLineColor: '#444444',
        gridLineColor: '#222222',
        size: 100,
        tileCount: 100,
        circular: false,
        showBackground: false,
        backgroundColor: '#111111'
    });
    assert.deepEqual(normalizeSceneGrid(), DEFAULT_SCENE_GRID);
});

test('grid floor materials use deterministic depth-safe coplanar layering', () => {
    const gridHelper = new THREE.LineSegments(
        createSceneGridGeometry(DEFAULT_SCENE_GRID),
        createSceneGridLineMaterial()
    );
    const { background, texture } = createSceneGridFloorMaterials();

    assert.equal(gridHelper.material.depthTest, true);
    assert.equal(gridHelper.material.depthWrite, false);
    assert.equal(gridHelper.material.transparent, true);
    assert.equal(gridHelper.material.polygonOffset, false);
    assert.equal(texture.depthTest, true);
    assert.equal(texture.depthWrite, true);
    assert.equal(texture.polygonOffset, true);
    assert.equal(texture.polygonOffsetFactor, 1);
    assert.equal(texture.polygonOffsetUnits, 1);
    assert.equal(background.depthTest, true);
    assert.equal(background.depthWrite, true);
    assert.equal(background.polygonOffset, true);
    assert.equal(background.polygonOffsetFactor, 2);
    assert.equal(background.polygonOffsetUnits, 2);
    assert.ok(background.polygonOffsetFactor > texture.polygonOffsetFactor,
        'the opaque underlay is pushed behind the texture and unoffset grid lines');

    gridHelper.geometry.dispose();
    gridHelper.material.dispose();
    background.dispose();
    texture.dispose();
});
test('scene lighting normalization accepts safe inputs and contains invalid values', () => {
    assert.equal(normalizeSceneColor('#abc'), '#aabbcc');
    assert.equal(normalizeSceneColor('#11223380'), '#11223380');
    assert.equal(normalizeSceneColor(0x123456), '#123456');
    assert.equal(normalizeSceneColor('not-a-color', '#fedcba'), '#fedcba');

    const normalized = normalizeSceneLighting({
        hemisphereSkyColor: '#123456',
        hemisphereGroundColor: 'invalid',
        hemisphereIntensity: -4,
        directionalColor: new THREE.Color('#abcdef'),
        directionalIntensity: Infinity,
        directionalPosition: { x: '3.5', y: NaN, z: 50000 }
    });
    assert.deepEqual(normalized, {
        hemisphereSkyColor: '#123456',
        hemisphereGroundColor: DEFAULT_SCENE_LIGHTING.hemisphereGroundColor,
        hemisphereIntensity: 0,
        directionalColor: '#abcdef',
        directionalIntensity: DEFAULT_SCENE_LIGHTING.directionalIntensity,
        directionalPosition: { x: 3.5, y: 14, z: 10000 }
    });

    const overheadSun = normalizeSceneLighting({
        directionalDirection: { x: 0, y: -1, z: 0 }
    });
    assert.ok(Math.abs(overheadSun.directionalPosition.x) < 1e-9);
    assert.ok(Math.abs(overheadSun.directionalPosition.z) < 1e-9);
    assert.ok(Math.abs(
        overheadSun.directionalPosition.y - Math.hypot(8, 14, 6)
    ) < 1e-9, 'sun direction is converted to a fixed-distance directional-light position');
    const zeroDirection = normalizeSceneLighting({
        directionalDirection: { x: 0, y: 0, z: 0 }
    }).directionalPosition;
    assert.ok(new THREE.Vector3(
        zeroDirection.x,
        zeroDirection.y,
        zeroDirection.z
    ).distanceTo(new THREE.Vector3(8, 14, 6)) < 1e-9,
    'a zero sun direction safely restores the legacy direction');

    assert.deepEqual(normalizeSceneGrid({
        showGrid: false,
        centerLineColor: '#abc',
        gridLineColor: 0x123456,
        size: 48,
        tileCount: 12,
        circular: true,
        showBackground: true,
        backgroundColor: '#fedcba'
    }), {
        floorEnabled: true, infinite: false,
        showGrid: false,
        centerLineColor: '#aabbcc',
        gridLineColor: '#123456',
        size: 48,
        tileCount: 12,
        circular: true,
        showBackground: true,
        backgroundColor: '#fedcba'
    });
    assert.deepEqual(normalizeSceneGrid({
        showGrid: null,
        centerLineColor: 'invalid',
        showBackground: 'yes',
        backgroundColor: Infinity
    }), DEFAULT_SCENE_GRID, 'invalid values fall back to the legacy appearance');
});

test('lighting ownership prevents stale cleanup from resetting a newer runtime', () => {
    const scene = createHarness();
    const oldOwner = {};
    const newOwner = {};
    const oldPosition = { x: 1, y: 2, z: 3 };

    assert.equal(SceneModule.api.applyLighting.call(scene, oldOwner, {
        hemisphereSkyColor: '#112233',
        directionalPosition: oldPosition
    }), true);
    oldPosition.x = 999;
    assert.equal(scene.directionalLight.position.x, 1,
        'the scene must not retain a mutable caller position');

    assert.equal(SceneModule.api.applyLighting.call(scene, newOwner, {
        hemisphereSkyColor: '#445566',
        hemisphereGroundColor: '#223344',
        hemisphereIntensity: 2,
        directionalColor: '#778899',
        directionalIntensity: 3,
        directionalDirection: { x: 1, y: 0, z: 0 }
    }), true);
    assert.equal(SceneModule.api.resetLighting.call(scene, oldOwner), false);
    assert.equal(colorHex(scene.hemisphereLight.color), '#445566');
    assert.ok(Math.abs(scene.directionalLight.position.x + Math.hypot(8, 14, 6)) < 1e-9);
    assert.ok(Math.abs(scene.directionalLight.position.y) < 1e-9);
    assert.ok(Math.abs(scene.directionalLight.position.z) < 1e-9);

    assert.equal(SceneModule.api.resetLighting.call(scene, newOwner), true);
    assert.equal(colorHex(scene.hemisphereLight.color),
        DEFAULT_SCENE_LIGHTING.hemisphereSkyColor);
    assert.equal(colorHex(scene.hemisphereLight.groundColor),
        DEFAULT_SCENE_LIGHTING.hemisphereGroundColor);
    assert.equal(scene.hemisphereLight.intensity,
        DEFAULT_SCENE_LIGHTING.hemisphereIntensity);
    assert.equal(colorHex(scene.directionalLight.color),
        DEFAULT_SCENE_LIGHTING.directionalColor);
    assert.equal(scene.directionalLight.intensity,
        DEFAULT_SCENE_LIGHTING.directionalIntensity);
    assert.deepEqual(scene.directionalLight.position.toArray(), [8, 14, 6]);
});

test('background ownership supports fallback then borrowed texture without disposal', () => {
    const scene = createHarness();
    const oldOwner = Symbol('old background runtime');
    const newOwner = Symbol('new background runtime');
    const texture = new THREE.Texture();
    let disposeCalls = 0;
    texture.dispose = () => { disposeCalls++; };

    assert.equal(SceneModule.api.applyBackground.call(scene, oldOwner, {
        color: '#12345680'
    }), true);
    assert.equal(scene.scene.background, null);
    assert.equal(colorHex(scene.renderer.getClearColor(new THREE.Color())), '#123456');
    assert.ok(Math.abs(scene.renderer.getClearAlpha() - 128 / 255) < 1e-9);

    assert.equal(SceneModule.api.applyBackground.call(scene, oldOwner, {
        color: '#12345680',
        texture
    }), true);
    assert.equal(scene.scene.background, texture);
    assert.equal(colorHex(scene.renderer.getClearColor(new THREE.Color())), '#123456');
    assert.ok(Math.abs(scene.renderer.getClearAlpha() - 128 / 255) < 1e-9,
        'the borrowed texture path retains a deterministic fallback clear alpha');

    assert.equal(SceneModule.api.applyBackground.call(scene, newOwner, {
        color: '#654321'
    }), true);
    assert.equal(SceneModule.api.resetBackground.call(scene, oldOwner), false);
    assert.equal(colorHex(scene.scene.background), '#654321');
    assert.equal(scene.renderer.getClearAlpha(), 1);

    assert.equal(SceneModule.api.resetBackground.call(scene, newOwner), true);
    assert.equal(colorHex(scene.scene.background), DEFAULT_SCENE_BACKGROUND_COLOR);
    assert.equal(colorHex(scene.renderer.getClearColor(new THREE.Color())),
        DEFAULT_SCENE_BACKGROUND_COLOR);
    assert.equal(scene.renderer.getClearAlpha(), 1);
    assert.equal(disposeCalls, 0, 'the scene borrows textures and must not dispose them');
});

test('live equirectangular backgrounds bypass the cached scene background path', () => {
    const scene = createHarness();
    const owner = Symbol('animated background runtime');
    const texture = new THREE.VideoTexture({});
    let disposeCalls = 0;
    texture.dispose = () => { disposeCalls++; };

    assert.equal(SceneModule.api.applyBackground.call(scene, owner, {
        color: '#12345680',
        texture,
        live: true
    }), true);
    assert.equal(scene.scene.background, null,
        'the VideoTexture must not enter Three r160\'s cached cubemap converter');
    assert.equal(scene.liveEquirectangularBackground.visible, true);
    assert.equal(scene.flatlandBackgroundSurface.visible, false);
    assert.equal(
        scene.liveEquirectangularBackground.material.uniforms.tEquirect.value,
        texture
    );
    assert.equal(
        scene.liveEquirectangularBackground.material.uniforms.decodeVideoTexture.value,
        true
    );
    assert.equal(scene.liveEquirectangularBackground.material.depthTest, true);
    assert.equal(
        scene.liveEquirectangularBackground.material.depthFunc,
        THREE.LessEqualDepth
    );
    assert.equal(scene.liveEquirectangularBackground.material.depthWrite, false);
    assert.equal(scene.liveEquirectangularBackground.material.side, THREE.BackSide);
    assert.equal(colorHex(scene.renderer.getClearColor(new THREE.Color())), '#123456');
    assert.ok(Math.abs(scene.renderer.getClearAlpha() - 128 / 255) < 1e-9);

    scene.viewMode = 'flatland';
    assert.equal(syncSceneBackgroundPresentation(scene), true);
    assert.equal(scene.liveEquirectangularBackground.visible, false,
        'Flatland does not direction-sample live media from a cube');
    assert.equal(
        scene.liveEquirectangularBackground.material.uniforms.tEquirect.value,
        null
    );
    assert.equal(scene.flatlandBackgroundSurface.visible, true);
    assert.equal(scene.flatlandBackgroundSurface.material.map, texture,
        'live media uses the same direct pixel backdrop as a still image');

    assert.equal(SceneModule.api.resetBackground.call(scene, owner), true);
    assert.equal(scene.liveEquirectangularBackground.visible, false);
    assert.equal(scene.flatlandBackgroundSurface.visible, false);
    assert.equal(scene.flatlandBackgroundSurface.material.map, null);
    assert.equal(scene.liveEquirectangularBackground.material.uniforms.tEquirect.value, null);
    assert.equal(
        scene.liveEquirectangularBackground.material.uniforms.decodeVideoTexture.value,
        false
    );
    assert.equal(disposeCalls, 0, 'the live surface borrows rather than disposes the texture');
});

test('live spatial skyboxes fill orthographic views while following the lens', () => {
    const surface = createLiveEquirectangularBackground();
    const camera = new THREE.OrthographicCamera(-20, 20, 10, -10, 0.1, 1000);
    camera.position.set(12, 250, -8);
    camera.rotation.set(-Math.PI / 2, 0.4, 0.2);
    camera.updateMatrixWorld(true);

    assert.equal(updateLiveEquirectangularBackgroundTransform(surface, camera), true);
    const position = new THREE.Vector3();
    const orientation = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    surface.matrixWorld.decompose(position, orientation, scale);
    assert.deepEqual(position.toArray(), camera.position.toArray(),
        'the spatial orthographic helper remains lens-centered');
    assert.deepEqual(scale.toArray(), [80, 80, 80],
        'the helper fills its parallel frustum');
    assert.ok(1 - Math.abs(orientation.w) < 1e-12,
        'camera rotation does not rotate the world-axis panorama');

    const perspective = new THREE.PerspectiveCamera(75, 2, 0.1, 1000);
    perspective.position.set(-3, 4, 9);
    perspective.updateMatrixWorld(true);
    assert.equal(updateLiveEquirectangularBackgroundTransform(surface, perspective), true);
    surface.matrixWorld.decompose(position, orientation, scale);
    assert.deepEqual(position.toArray(), perspective.position.toArray());
    assert.deepEqual(scale.toArray(), [1, 1, 1],
        'returning to a perspective camera clears the Flatland-only scale');

    surface.geometry.dispose();
    surface.material.dispose();
});

test('Flatland backdrop maps source pixels onto a world-origin plane', () => {
    const surface = createFlatlandBackgroundSurface();
    const texture = new THREE.Texture({ width: 1774, height: 887 });

    assert.equal(flatlandBackgroundTextureAspect(texture), 2);
    assert.equal(updateFlatlandBackgroundSurface(surface, texture), true);
    assert.deepEqual(surface.position.toArray(), [0, FLATLAND_SKYBOX_DEPTH, 0]);
    assert.deepEqual(surface.scale.toArray(), [
        FLATLAND_SKYBOX_SIZE * 2,
        FLATLAND_SKYBOX_SIZE,
        1
    ]);
    assert.ok(Math.abs(surface.rotation.x + Math.PI / 2) < 1e-12);
    const uv = surface.geometry.getAttribute('uv');
    const uRadius = (FLATLAND_SKYBOX_SIZE * 2)
        / (FLATLAND_SKYBOX_IMAGE_HEIGHT * 2) / 2;
    const vRadius = FLATLAND_SKYBOX_SIZE
        / FLATLAND_SKYBOX_IMAGE_HEIGHT / 2;
    assert.deepEqual(Array.from(uv.array), [
        0.5 - uRadius, 0.5 + vRadius,
        0.5 + uRadius, 0.5 + vRadius,
        0.5 - uRadius, 0.5 - vRadius,
        0.5 + uRadius, 0.5 - vRadius
    ]);
    assert.equal(surface.material.side, THREE.FrontSide);
    assert.equal(surface.material.depthWrite, false);
    assert.equal(surface.material.map, null);

    surface.geometry.dispose();
    surface.material.dispose();
});

test('still skyboxes use the world-origin plane only while Flatland is active', () => {
    const scene = createHarness();
    const owner = Symbol('static background runtime');
    const texture = new THREE.Texture({ width: 1774, height: 887 });

    scene.viewMode = 'flatland';
    assert.equal(SceneModule.api.applyBackground.call(scene, owner, {
        color: '#123456',
        texture,
        environment: true
    }), true);
    assert.equal(scene.scene.background, null);
    assert.equal(scene.scene.environment, texture);
    assert.equal(scene.liveEquirectangularBackground.visible, false);
    assert.equal(scene.flatlandBackgroundSurface.visible, true);
    assert.equal(scene.flatlandBackgroundSurface.material.map, texture);
    assert.deepEqual(scene.flatlandBackgroundSurface.position.toArray(), [
        0,
        FLATLAND_SKYBOX_DEPTH,
        0
    ]);

    scene.viewMode = 'spatial';
    assert.equal(syncSceneBackgroundPresentation(scene), true);
    assert.equal(scene.scene.background, texture,
        'spatial mode restores Three\'s static background path');
    assert.equal(scene.liveEquirectangularBackground.visible, false);
    assert.equal(scene.flatlandBackgroundSurface.visible, false);
    assert.equal(scene.flatlandBackgroundSurface.material.map, null);

    scene.viewMode = 'flatland';
    assert.equal(syncSceneBackgroundPresentation(scene), true);
    assert.equal(scene.scene.background, null);
    assert.equal(scene.liveEquirectangularBackground.visible, false);
    assert.equal(scene.flatlandBackgroundSurface.visible, true);
    assert.equal(
        scene.flatlandBackgroundSurface.material.map,
        texture,
        'returning to Flatland reuses the borrowed texture without reloading it'
    );

    scene.liveEquirectangularBackground.geometry.dispose();
    scene.liveEquirectangularBackground.material.dispose();
    scene.flatlandBackgroundSurface.geometry.dispose();
    scene.flatlandBackgroundSurface.material.dispose();
});

test('authored cameras suspend the Flatland backdrop until navigation resumes', () => {
    const scene = createHarness();
    const owner = Symbol('authored-camera-background');
    const texture = new THREE.Texture({ width: 2048, height: 1024 });
    const flatlandCamera = new THREE.OrthographicCamera(-10, 10, 10, -10);
    const authoredCamera = new THREE.PerspectiveCamera();
    let navigationActive = false;
    scene.viewMode = 'flatland';
    scene.flatlandCamera = flatlandCamera;
    scene.navigationCamera = flatlandCamera;
    scene.renderCamera = authoredCamera;
    scene.cameraDirector = { isNavigationActive: () => navigationActive };

    assert.equal(SceneModule.api.applyBackground.call(scene, owner, { texture }), true);
    assert.equal(scene.scene.background, texture);
    assert.equal(scene.flatlandBackgroundSurface.visible, false,
        'the authored perspective camera retains the ordinary skybox');

    navigationActive = true;
    scene.renderCamera = flatlandCamera;
    assert.equal(syncSceneBackgroundPresentation(scene), true);
    assert.equal(scene.scene.background, null);
    assert.equal(scene.flatlandBackgroundSurface.visible, true,
        'the origin plane returns with the Flatland navigation camera');

    scene.liveEquirectangularBackground.geometry.dispose();
    scene.liveEquirectangularBackground.material.dispose();
    scene.flatlandBackgroundSurface.geometry.dispose();
    scene.flatlandBackgroundSurface.material.dispose();
});

test('grid ownership composes lines, underlay, and a borrowed texture and rejects stale cleanup', () => {
    const scene = createHarness();
    const oldOwner = Symbol('old grid runtime');
    const newOwner = Symbol('new grid runtime');
    const texture = new THREE.Texture();
    let disposeCalls = 0;
    texture.dispose = () => { disposeCalls++; };

    assert.equal(SceneModule.api.applyGridAppearance.call(scene, oldOwner, {
        showGrid: false,
        centerLineColor: '#fedcba40',
        gridLineColor: '#abcdef80',
        size: 50,
        tileCount: 10,
        circular: true,
        showBackground: true,
        backgroundColor: '#12345680',
        texture
    }), true);
    assert.equal(scene.gridHelper.visible, false);
    assert.equal(scene.gridFloorBackground.visible, true);
    assert.equal(colorHex(scene.gridFloorBackground.material.color), '#123456');
    assert.ok(Math.abs(scene.gridFloorBackground.material.opacity - 128 / 255) < 1e-9);
    assert.equal(scene.gridFloorBackground.material.transparent, true);
    assert.equal(scene.gridFloorGeometry.type, 'CircleGeometry');
    assert.equal(scene.gridFloorGeometry.parameters.radius, 25,
        'circle diameter matches the authored square side length');
    assert.equal(scene.shadowCatcher.geometry, scene.gridFloorGeometry,
        'shadows stop at exactly the same edge as the visible floor');
    assert.deepEqual(SceneModule.api.getGridFloorBounds.call(scene), {
        floorEnabled: true, infinite: false, size: 50, tileCount: 10, circular: true
    });
    assert.equal(scene.gridFloorTexture.visible, true);
    assert.equal(scene.gridFloorTexture.material.map, texture);
    assert.equal(gridVertexColor(scene.gridHelper, 0), '#abcdef');
    assert.equal(gridVertexColor(scene.gridHelper, 5 * 4), '#fedcba');
    assert.ok(Math.abs(gridVertexAlpha(scene.gridHelper, 0) - 128 / 255) < 1e-6);
    assert.ok(Math.abs(gridVertexAlpha(scene.gridHelper, 5 * 4) - 64 / 255) < 1e-6);

    assert.equal(SceneModule.api.applyGridAppearance.call(scene, newOwner, {
        showGrid: true,
        centerLineColor: '#112233',
        gridLineColor: '#334455',
        showBackground: false
    }), true);
    assert.equal(scene.gridHelper.visible, true);
    assert.equal(scene.gridFloorBackground.visible, false);
    assert.equal(scene.gridFloorTexture.visible, false);
    assert.equal(scene.gridFloorTexture.material.map, null);
    assert.equal(SceneModule.api.resetGridAppearance.call(scene, oldOwner), false);
    assert.equal(gridVertexColor(scene.gridHelper, 0), '#334455');

    assert.equal(SceneModule.api.resetGridAppearance.call(scene, newOwner), true);
    assert.equal(scene.gridHelper.visible, true);
    assert.equal(scene.gridFloorBackground.visible, false);
    assert.equal(scene.gridFloorTexture.visible, false);
    assert.equal(scene.gridFloorTexture.material.map, null);
    assert.equal(gridVertexColor(scene.gridHelper, 0), DEFAULT_SCENE_GRID.gridLineColor);
    assert.equal(gridVertexColor(scene.gridHelper, 50 * 4), DEFAULT_SCENE_GRID.centerLineColor);
    assert.equal(disposeCalls, 0, 'core.scene borrows the component-owned texture');

    scene.gridHelper.geometry.dispose();
    scene.gridHelper.material.dispose();
    scene.gridFloorBackground.geometry.dispose();
    scene.gridFloorBackground.material.dispose();
    scene.gridFloorTexture.material.dispose();
});

test('odd tile counts leave off-center middle boundaries in the regular line color', () => {
    const scene = createHarness();
    const owner = Symbol('odd grid runtime');

    assert.equal(SceneModule.api.applyGridAppearance.call(scene, owner, {
        size: 9,
        tileCount: 3,
        centerLineColor: '#ff000040',
        gridLineColor: '#00ff0080'
    }), true);
    const geometry = scene.gridHelper.geometry;
    const positions = geometry.getAttribute('position');
    for (let group = 0; group <= 3; group++) {
        assert.notEqual(positions.getZ(group * 4), 0,
            'an odd tile count has no boundary on the center axis');
        assert.equal(gridVertexColor(scene.gridHelper, group * 4), '#00ff00');
        assert.ok(Math.abs(gridVertexAlpha(scene.gridHelper, group * 4) - 128 / 255) < 1e-6);
    }

    // Recoloring without rebuilding geometry must preserve the same rule.
    assert.equal(SceneModule.api.applyGridAppearance.call(scene, owner, {
        size: 9,
        tileCount: 3,
        centerLineColor: '#0000ff20',
        gridLineColor: '#ffff00c0'
    }), true);
    assert.equal(scene.gridHelper.geometry, geometry);
    for (let group = 0; group <= 3; group++) {
        assert.equal(gridVertexColor(scene.gridHelper, group * 4), '#ffff00');
        assert.ok(Math.abs(gridVertexAlpha(scene.gridHelper, group * 4) - 192 / 255) < 1e-6);
    }
});

test('circular floor geometry rebuilds when tile count changes segment density', () => {
    const scene = createHarness();
    const owner = Symbol('circular grid runtime');

    assert.equal(SceneModule.api.applyGridAppearance.call(scene, owner, {
        size: 50,
        tileCount: 10,
        circular: true
    }), true);
    const firstCircle = scene.gridFloorGeometry;
    assert.equal(firstCircle.type, 'CircleGeometry');
    assert.equal(firstCircle.parameters.segments, 48);
    let firstDisposals = 0;
    firstCircle.addEventListener('dispose', () => { firstDisposals++; });

    assert.equal(SceneModule.api.applyGridAppearance.call(scene, owner, {
        size: 50,
        tileCount: 40,
        circular: true
    }), true);
    assert.notEqual(scene.gridFloorGeometry, firstCircle);
    assert.equal(scene.gridFloorGeometry.parameters.segments, 80);
    assert.equal(scene.gridFloorBackground.geometry, scene.gridFloorGeometry);
    assert.equal(scene.gridFloorTexture.geometry, scene.gridFloorGeometry);
    assert.equal(scene.shadowCatcher.geometry, scene.gridFloorGeometry);
    assert.equal(firstDisposals, 1);
});

test('scene teardown disposes owned environment surfaces but not borrowed textures', () => {
    const scene = createHarness();
    const gridHelper = scene.gridHelper;
    const floorGeometry = scene.gridFloorBackground.geometry;
    const backgroundMaterial = scene.gridFloorBackground.material;
    const textureMaterial = scene.gridFloorTexture.material;
    const liveGeometry = scene.liveEquirectangularBackground.geometry;
    const liveMaterial = scene.liveEquirectangularBackground.material;
    const flatlandGeometry = scene.flatlandBackgroundSurface.geometry;
    const flatlandMaterial = scene.flatlandBackgroundSurface.material;
    const borrowedTexture = new THREE.Texture();
    textureMaterial.map = borrowedTexture;
    liveMaterial.uniforms.tEquirect.value = borrowedTexture;
    flatlandMaterial.map = borrowedTexture;
    scene.liveEquirectangularBackground.visible = true;
    const disposed = [];
    gridHelper.geometry.addEventListener('dispose', () => disposed.push('grid-geometry'));
    gridHelper.material.addEventListener('dispose', () => disposed.push('grid-material'));
    floorGeometry.addEventListener('dispose', () => disposed.push('floor-geometry'));
    scene.shadowCatcher.material.addEventListener('dispose', () => disposed.push('shadow-material'));
    backgroundMaterial.addEventListener('dispose', () => disposed.push('background-material'));
    textureMaterial.addEventListener('dispose', () => disposed.push('texture-material'));
    liveGeometry.addEventListener('dispose', () => disposed.push('live-background-geometry'));
    liveMaterial.addEventListener('dispose', () => disposed.push('live-background-material'));
    flatlandGeometry.addEventListener('dispose', () => {
        disposed.push('flatland-background-geometry');
    });
    flatlandMaterial.addEventListener('dispose', () => {
        disposed.push('flatland-background-material');
    });
    let textureDisposals = 0;
    borrowedTexture.dispose = () => { textureDisposals++; };
    let rendererDisposals = 0;
    scene.renderer = {
        domElement: { remove() {} },
        dispose() { rendererDisposals++; },
        forceContextLoss() {}
    };
    scene.crosshair = { remove() {} };
    scene.hoveredEntityId = null;
    scene.camera = new THREE.PerspectiveCamera();
    scene.camera.position.y = WALK_CAMERA_HEIGHT;
    scene.cameraMode = 'first';
    scene.thirdPersonPositionOffset = { x: 0, y: 0, z: 0 };
    scene.walkMode = true;
    scene.walkVerticalVelocity = WALK_JUMP_SPEED;

    const reloadState = SceneModule.onUnload.call(
        scene,
        { modules: { emit() {} } },
        { reloading: true }
    );

    assert.deepEqual(disposed.sort(), [
        'background-material',
        'flatland-background-geometry',
        'flatland-background-material',
        'floor-geometry',
        'grid-geometry',
        'grid-material',
        'live-background-geometry',
        'live-background-material',
        'shadow-material',
        'texture-material'
    ]);
    assert.equal(textureMaterial.map, null);
    assert.equal(flatlandMaterial.map, null);
    assert.equal(textureDisposals, 0);
    assert.equal(rendererDisposals, 1);
    assert.equal(scene.gridHelper, null);
    assert.equal(scene.gridFloorBackground, null);
    assert.equal(scene.gridFloorTexture, null);
    assert.equal(liveMaterial.uniforms.tEquirect.value, null);
    assert.equal(scene.liveEquirectangularBackground, null);
    assert.equal(scene.flatlandBackgroundSurface, null);
    assert.equal(reloadState.walkMode, true);
    assert.equal(reloadState.walkVerticalVelocity, WALK_JUMP_SPEED);
    assert.equal(reloadState.camera.position.y, WALK_CAMERA_HEIGHT);
});

test('Walk Mode persists, falls naturally, and preserves a position beneath the floor', () => {
    const harness = createWalkHarness({ y: 6 });
    const { scene, keys, storageWrites, emitted } = harness;
    scene.velocity.set(1, 4, 1);

    assert.equal(scene.api.setWalkMode(true), true);
    assert.equal(scene.api.getWalkMode(), true);
    assert.equal(scene.camera.position.y, 6, 'enabling above ground begins a fall in place');
    assert.equal(scene.walkGrounded, false);
    assert.equal(scene.walkVerticalVelocity, 0);
    assert.equal(scene.velocity.y, 0);
    assert.deepEqual(storageWrites, [{ key: 'walkMode', value: true }]);
    assert.deepEqual(emitted, [{
        event: 'camera:walk-mode-changed',
        payload: { enabled: true }
    }]);

    keys.forward = true;
    keys.up = true;
    const beforeZ = scene.camera.position.z;
    harness.handleInput(0.1);
    assert.ok(scene.camera.position.z < beforeZ, 'horizontal movement remains active');
    assert.ok(scene.camera.position.y < 6, 'gravity, not the up flight axis, controls height');
    assert.equal(scene.velocity.y, 0);

    for (let index = 0; index < 100 && !scene.walkGrounded; index++) {
        harness.handleInput(0.05);
    }
    assert.equal(scene.walkGrounded, true);
    assert.equal(scene.camera.position.y, WALK_CAMERA_HEIGHT);

    scene.walkVerticalVelocity = WALK_JUMP_SPEED;
    scene.velocity.y = 3;
    assert.equal(scene.api.setWalkMode(false), false);
    assert.equal(scene.walkVerticalVelocity, 0);
    assert.equal(scene.velocity.y, 0);
    assert.equal(scene.walkGrounded, false);
    assert.deepEqual(storageWrites.at(-1), { key: 'walkMode', value: false });

    const belowGround = createWalkHarness({ y: -4 });
    belowGround.scene.api.setWalkMode(true, { persist: false });
    assert.equal(belowGround.scene.camera.position.y, -4);
    assert.equal(belowGround.scene.walkGrounded, false);
    belowGround.scene._updateWalkVertical(0.05);
    assert.ok(belowGround.scene.camera.position.y < -4);
    assert.deepEqual(belowGround.storageWrites, []);
});

test('Walk jump uses capped gravity and only the same rapid Up key toggles flight', () => {
    const target = { tagName: 'CANVAS', closest: () => null };
    const jump = createWalkHarness({ walkMode: true });
    assert.equal(jump.scene._onWalkUpAction({
        code: 'Space', timeStamp: 100, repeat: false, target
    }), 'jump');
    assert.equal(jump.scene.walkVerticalVelocity, WALK_JUMP_SPEED);
    assert.equal(jump.scene.walkGrounded, false);

    jump.scene._updateWalkVertical(10);
    assert.ok(jump.scene.camera.position.y > WALK_CAMERA_HEIGHT,
        'a stalled frame is capped instead of consuming the complete jump');
    assert.ok(Math.abs(
        jump.scene.camera.position.y
        - (WALK_CAMERA_HEIGHT
            + (WALK_JUMP_SPEED + (WALK_GRAVITY * WALK_MAX_PHYSICS_DELTA))
                * WALK_MAX_PHYSICS_DELTA)
    ) < 1e-9);
    for (let index = 0; index < 100 && !jump.scene.walkGrounded; index++) {
        jump.scene._updateWalkVertical(0.05);
    }
    assert.equal(jump.scene.walkGrounded, true);
    assert.equal(jump.scene.camera.position.y, WALK_CAMERA_HEIGHT);

    const toggle = createWalkHarness({ walkMode: true });
    assert.equal(toggle.scene._onWalkUpAction({
        code: 'Space', timeStamp: 1000, repeat: false, target
    }), 'jump');
    assert.equal(toggle.scene._onWalkUpAction({
        code: 'Space', timeStamp: 1200, repeat: false, target
    }), 'toggle');
    assert.equal(toggle.scene.walkMode, false);
    assert.equal(toggle.scene.walkVerticalVelocity, 0,
        'leaving Walk Mode discards jump physics');

    const alternating = createWalkHarness();
    assert.equal(alternating.scene._onWalkUpAction({
        code: 'Space', timeStamp: 2000, repeat: false, target
    }), 'tap');
    assert.equal(alternating.scene._onWalkUpAction({
        code: 'KeyR', timeStamp: 2100, repeat: false, target
    }), 'tap');
    assert.equal(alternating.scene.walkMode, false,
        'alternating two keys bound to Up is not a double tap');
    assert.equal(alternating.scene._onWalkUpAction({
        code: 'KeyR', timeStamp: 2200, repeat: false, target
    }), 'toggle');
    assert.equal(alternating.scene.walkMode, true);

    const ignored = createWalkHarness({ walkMode: true });
    ignored.scene._onWalkUpAction({ code: 'Space', timeStamp: 3000, target });
    assert.equal(ignored.scene._onWalkUpAction({
        code: 'Space', timeStamp: 3050, target, repeat: true
    }), 'ignored');
    assert.equal(ignored.scene._onWalkUpAction({
        code: 'Space', timeStamp: 3100, target
    }), 'tap', 'an ignored repeat resets the gesture');
    assert.equal(ignored.scene.walkMode, true);
    assert.equal(ignored.scene._onWalkUpAction({
        code: 'Space', timeStamp: 3150, target, defaultPrevented: true
    }), 'ignored');
    assert.equal(ignored.scene._onWalkUpAction({
        code: 'Space', timeStamp: 3175, target, metaKey: true
    }), 'ignored', 'modified Up presses do not jump or count toward a toggle');
    assert.equal(ignored.scene._onWalkUpAction({
        code: 'Space', timeStamp: 3200,
        target: { tagName: 'BUTTON', closest: () => null }
    }), 'ignored');
});

test('player pose uses a grounded first-person root and the stable third-person anchor', () => {
    const walk = createWalkHarness({ walkMode: true });
    walk.scene.camera.position.set(2, WALK_CAMERA_HEIGHT, 3);
    assert.deepEqual(walk.scene.api.getPlayerPose().position, { x: 2, y: 0, z: 3 });

    walk.scene.cameraMode = 'third';
    walk.scene.thirdPersonPlayerPosition = new THREE.Vector3(2, 1, 3);
    walk.scene.thirdPersonPlayerQuaternion = new THREE.Quaternion();
    assert.deepEqual(walk.scene.api.getPlayerPose().position, { x: 2, y: 1, z: 3 });

    const fly = createWalkHarness({ walkMode: false, y: 5 });
    assert.deepEqual(fly.scene.api.getPlayerPose().position, {
        x: 0,
        y: 5 - getFirstPersonCameraHeight(false),
        z: 0
    }, 'Fly Mode publishes the body root below its disc-centered camera');
    fly.scene.cameraMode = 'third';
    fly.scene.thirdPersonPlayerPosition = new THREE.Vector3(-4, 6, 8);
    fly.scene.thirdPersonPlayerQuaternion = new THREE.Quaternion();
    assert.deepEqual(fly.scene.api.getPlayerPose().position, { x: -4, y: 6, z: 8 });
});

test('Walk reload state preserves a jump launched at the camera origin', () => {
    const restored = resolveWalkRuntimeState({
        walkMode: true,
        walkVerticalVelocity: WALK_JUMP_SPEED
    }, WALK_CAMERA_HEIGHT);
    assert.deepEqual(restored, {
        hasPreviousWalkMode: true,
        walkMode: true,
        walkVerticalVelocity: WALK_JUMP_SPEED,
        walkGrounded: false,
        cameraY: WALK_CAMERA_HEIGHT
    });

    const falling = resolveWalkRuntimeState({
        walkMode: true,
        walkVerticalVelocity: -2
    }, WALK_CAMERA_HEIGHT);
    assert.equal(falling.walkGrounded, true);
    assert.equal(falling.walkVerticalVelocity, 0);

    const belowFloor = resolveWalkRuntimeState({
        walkMode: true,
        walkVerticalVelocity: -3
    }, -4);
    assert.equal(belowFloor.cameraY, WALK_CAMERA_HEIGHT);
    assert.equal(belowFloor.walkGrounded, true);
    assert.equal(belowFloor.walkVerticalVelocity, 0);
});

test('Walk reload retains below-floor falling and grounded state through two reloads', () => {
    for (const grounded of [false, true]) {
        const { scene } = createWalkHarness({ walkMode: true, y: -4 });
        scene.camera.position.x = 80;
        scene.walkGrounded = grounded;
        scene.walkVerticalVelocity = grounded ? 0 : -3;
        scene.thirdPersonPositionOffset = { x: 0, y: 0, z: 0 };
        scene._cancelLeftCameraDrag = () => {};
        scene.walkColliders = new Map(grounded ? [['platform', {
            center: { x: 80, y: -5 - WALK_CAMERA_HEIGHT, z: 0 },
            halfSize: { x: 2, y: 1, z: 2 }, walkable: true
        }]] : []);
        for (let reload = 0; reload < 2; reload++) {
            const before = scene.camera.position.clone();
            const velocity = scene.walkVerticalVelocity;
            const state = SceneModule.onUnload.call(scene, scene.grid, { reloading: true });
            const restored = resolveWalkRuntimeState(state, state.camera.position.y, { restoring: true });
            Object.assign(scene, restored, { walkColliders: state.walkColliders });
            scene.camera.position.y = restored.cameraY;
            assert.deepEqual(scene.camera.position, before);
            assert.equal(scene.walkVerticalVelocity, velocity);
            assert.equal(scene.walkGrounded, grounded);
            assert.equal(state.walkGrounded, grounded);
            scene._updateWalkVertical(0.05);
            if (grounded) {
                assert.equal(scene.camera.position.y, before.y);
            } else {
                assert.ok(scene.camera.position.y < before.y);
                assert.ok(scene.walkVerticalVelocity < velocity);
            }
        }
    }
});

test('Walk reload preserves falling at zero-height crossing and recovers invalid heights', () => {
    const state = { walkMode: true, walkGrounded: false, walkVerticalVelocity: -3 };
    const grounded = resolveWalkRuntimeState({ ...state, walkGrounded: true, walkVerticalVelocity: 0 }, WALK_CAMERA_HEIGHT, { restoring: true });
    assert.equal(grounded.cameraY, WALK_CAMERA_HEIGHT);
    assert.equal(grounded.walkGrounded, true);
    const jumping = resolveWalkRuntimeState({ ...state, walkVerticalVelocity: WALK_JUMP_SPEED }, WALK_CAMERA_HEIGHT, { restoring: true });
    assert.equal(jumping.walkGrounded, false);
    assert.equal(jumping.walkVerticalVelocity, WALK_JUMP_SPEED);
    const crossing = resolveWalkRuntimeState(state, WALK_CAMERA_HEIGHT, { restoring: true });
    assert.equal(crossing.walkGrounded, false);
    assert.equal(crossing.walkVerticalVelocity, -3);
    for (const cameraY of [NaN, Infinity, -Infinity, undefined]) {
        const recovered = resolveWalkRuntimeState(state, cameraY, { restoring: true });
        assert.equal(recovered.cameraY, WALK_CAMERA_HEIGHT);
        assert.equal(recovered.walkVerticalVelocity, 0);
        assert.equal(recovered.walkGrounded, true);
    }
    const invalidVelocity = resolveWalkRuntimeState({ ...state, walkVerticalVelocity: NaN }, -4, { restoring: true });
    assert.equal(invalidVelocity.walkVerticalVelocity, 0);
    assert.equal(invalidVelocity.cameraY, -4);
    const fly = resolveWalkRuntimeState({ ...state, walkMode: false }, -4, { restoring: true });
    assert.equal(fly.cameraY, -4);
    assert.equal(fly.walkVerticalVelocity, 0);
    assert.equal(fly.walkGrounded, false);
    const spawn = resolveWalkRuntimeState({ walkMode: true }, -4);
    assert.equal(spawn.cameraY, WALK_CAMERA_HEIGHT);
    assert.equal(spawn.walkGrounded, true);
});

test('resetMovement clears walk physics, tap state, and recomputes the ground constraint', () => {
    const harness = createWalkHarness({ walkMode: true, y: 4 });
    const { scene } = harness;
    scene.velocity.set(1, 2, 3);
    scene.walkVerticalVelocity = WALK_JUMP_SPEED;
    scene._lastWalkUpTapAt = 100;
    scene._lastWalkUpTapCode = 'Space';
    assert.equal(scene.api.resetMovement(), true);
    assert.deepEqual(scene.velocity.toArray(), [0, 0, 0]);
    assert.equal(scene.walkVerticalVelocity, 0);
    assert.equal(scene.walkGrounded, false);
    assert.equal(scene._lastWalkUpTapAt, null);
    assert.equal(scene._lastWalkUpTapCode, null);

    scene.camera.position.y = -2;
    scene.api.resetMovement();
    assert.equal(scene.camera.position.y, -2);
    assert.equal(scene.walkGrounded, false);
});

test('Walk Up action binding is single-owner and cleans up across input reloads', () => {
    const harness = createWalkHarness();
    const { scene, actionListeners, suppressedKeyDownListeners } = harness;
    scene._walkUpHandler = (event) => scene._onWalkUpAction(event);
    scene._walkSuppressedHandler = ({ action }) => {
        if (action === 'up') scene._resetWalkTapGesture();
    };
    scene._walkInputApi = null;
    scene._bindWalkInput = SceneModule._bindWalkInput.bind(scene);
    scene._unbindWalkInput = SceneModule._unbindWalkInput.bind(scene);

    assert.equal(scene._bindWalkInput(), true);
    assert.equal(actionListeners.get('up')?.size, 1);
    assert.equal(suppressedKeyDownListeners.size, 1);
    assert.equal(scene._bindWalkInput(), false);
    assert.equal(actionListeners.get('up')?.size, 1, 'repeat binding does not duplicate callbacks');
    scene._lastWalkUpTapAt = 10;
    scene._lastWalkUpTapCode = 'Space';
    for (const handler of suppressedKeyDownListeners) handler({ action: 'up' });
    assert.equal(scene._lastWalkUpTapAt, null,
        'a UI-suppressed Up press invalidates the pending double tap');
    scene._lastWalkUpTapAt = 20;
    scene._lastWalkUpTapCode = 'Space';
    assert.equal(scene._unbindWalkInput(), true);
    assert.equal(actionListeners.get('up')?.size, 0);
    assert.equal(suppressedKeyDownListeners.size, 0);
    assert.equal(scene._lastWalkUpTapAt, null);
    assert.equal(scene._lastWalkUpTapCode, null);
});

test('procedural atmosphere defers to authored backgrounds and survives stale runtime cleanup', () => {
    const scene = createHarness();
    scene.api = {};
    for (const name of ['applyBackground','resetBackground','applyAtmosphere','resetAtmosphere']) {
        scene.api[name] = SceneModule.api[name].bind(scene);
    }
    const first=Symbol('sky'), replacement=Symbol('new sky'), media=Symbol('skybox');
    const sky=new THREE.Texture(), next=new THREE.Texture(), image=new THREE.Texture();
    scene.api.applyAtmosphere(first,{texture:sky,environment:true});
    assert.equal(scene.scene.background,sky);assert.equal(scene.scene.environment,sky);
    scene.api.applyBackground(media,{texture:image,environment:true});
    scene.api.applyAtmosphere(replacement,{texture:next,environment:true});
    assert.equal(scene.scene.background,image);
    scene.api.resetAtmosphere(first);assert.equal(scene.scene.background,image);
    scene.api.resetBackground(media);assert.equal(scene.scene.background,next);
    scene.api.resetAtmosphere(replacement);assert.equal(scene.scene.environment,null);
    sky.dispose();next.dispose();image.dispose();
});

test('HDR procedural backgrounds use tone mapping and their separate lighting texture', () => {
    const scene=createHarness();const texture=new THREE.Texture(),environment=new THREE.Texture();
    SceneModule.api.applyBackground.call(scene,Symbol('sky'),{texture,live:true,dynamicEnvironment:true,environment:true,environmentTexture:environment});
    assert.equal(scene.liveEquirectangularBackground.material.toneMapped,true);
    assert.equal(scene.scene.environment,environment);
    SceneModule.api.applyBackground.call(scene,Symbol('video'),{texture,live:true,environment:true});
    assert.equal(scene.liveEquirectangularBackground.material.toneMapped,false);
    assert.equal(scene.scene.environment,null);
    texture.dispose();environment.dispose();
});

test('screen-resolution procedural sky borrows current uniforms and detaches for media backgrounds', () => {
    const scene=createHarness(),texture=new THREE.Texture();
    const uniforms={moonSize:{value:.52}};
    SceneModule.api.applyBackground.call(scene,Symbol('sky'),{texture,live:true,dynamicEnvironment:true,proceduralUniforms:uniforms});
    assert.equal(scene.liveEquirectangularBackground.material.defines.GRID_PROCEDURAL_SKY,1);
    assert.equal(scene.liveEquirectangularBackground.material.uniforms.moonSize,uniforms.moonSize);
    SceneModule.api.applyBackground.call(scene,Symbol('media'),{texture,live:true});
    assert.equal(scene.liveEquirectangularBackground.material.defines.GRID_PROCEDURAL_SKY,undefined);
    texture.dispose();
});

test('moon light is directional, bounded, and clears independently of the sun', async () => {
    const {applyMoonLight}=await import('../src/modules/core/scene/index.js');
    const light=new THREE.DirectionalLight();
    applyMoonLight(light,{intensity:.3,direction:[1,1,0]});
    assert.equal(light.intensity,.3);assert.ok(Math.abs(light.position.length()-100)<1e-8);
    assert.ok(light.position.x>0 && light.position.y>0);
    applyMoonLight(light,null);assert.equal(light.intensity,0);
    applyMoonLight(light,{intensity:NaN,direction:[NaN,Infinity,0]});
    assert.equal(light.intensity,0);assert.ok(light.position.toArray().every(Number.isFinite));
});

test('moon shadows follow the moon and turn off when eclipsed or disabled', async () => {
    const {applyMoonLight}=await import('../src/modules/core/scene/index.js');
    const light=new THREE.DirectionalLight();
    applyMoonLight(light,{intensity:.35,direction:[1,1,0]});
    assert.equal(light.castShadow,true);
    assert.ok(light.shadow.camera.far>light.position.length());
    const before=light.position.clone();
    applyMoonLight(light,{intensity:.1,direction:[-1,1,0]});
    assert.ok(light.position.x<0 && before.x>0);
    applyMoonLight(light,{intensity:.35,direction:[0,1,0],castShadow:false});
    assert.equal(light.castShadow,false);
    applyMoonLight(light,{intensity:0,direction:[0,1,0]});
    assert.equal(light.castShadow,false);
    applyMoonLight(light,null);assert.equal(light.castShadow,false);
});

test('fallback Walk Mode falls at grid edges and lands on authored platforms below zero', () => {
    for (const circular of [false, true]) {
        const { scene } = createWalkHarness({ walkMode: true });
        scene._gridFloorBounds = { size: 10, tileCount: 24, circular };
        scene.camera.position.set(0, WALK_CAMERA_HEIGHT, 0);
        scene._updateWalkVertical(0.05);
        assert.equal(scene.walkGrounded, true);
        scene.camera.position.x = circular ? 4 : 6;
        scene.camera.position.z = circular ? 4 : 0;
        scene._updateWalkVertical(0.05);
        assert.equal(scene.walkGrounded, false);
        scene.walkColliders = new Map([['platform', {
            shape: 'box', center: { x: scene.camera.position.x, y: -5.1, z: scene.camera.position.z },
            halfSize: { x: 2, y: 0.1, z: 2 }, walkable: true
        }]]);
        for (let index = 0; index < 15; index++) scene._updateWalkVertical(0.05);
        assert.ok(scene.camera.position.y < -1);
        for (let index = 0; index < 40 && !scene.walkGrounded; index++) scene._updateWalkVertical(0.05);
        assert.equal(scene.walkGrounded, true);
        assert.ok(Math.abs(scene.camera.position.y - (-5 + WALK_CAMERA_HEIGHT)) < 1e-8);
        scene.camera.position.set(0, -2, 0);
        scene.api.resetMovement();
        scene._updateWalkVertical(0.05);
        assert.ok(scene.camera.position.y < -2, 'moving back under the grid does not teleport upward');
    }
});

test('fallback Walk updates preserve restored falling poses just below the finite floor', () => {
    for (const cameraMode of ['first', 'third']) {
        for (const circular of [false, true]) {
            const { scene } = createWalkHarness({ walkMode: true });
            scene.cameraMode = cameraMode;
            scene._gridFloorBounds = { size: 10, tileCount: 24, circular };
            const restoredY = -0.2 + (cameraMode === 'first' ? WALK_CAMERA_HEIGHT : 0);
            scene.camera.position.set(0, restoredY, 0);
            scene.walkGrounded = false;
            scene.walkVerticalVelocity = -1;
            scene._updateWalkVertical(0.05);
            assert.ok(scene.camera.position.y < restoredY,
                `${cameraMode}/${circular}: a falling pose below the floor must keep falling`);
            assert.equal(scene.walkGrounded, false);
            assert.ok(scene.walkVerticalVelocity < -1);
        }
    }
});


function useWalkVrmOrigin(scene, eyeHeight = 1.7) {
    scene.avatarCameraKey = 'vrm:' + 'a'.repeat(64);
    scene.avatarOrbitOrigins = { [scene.avatarCameraKey]: eyeHeight };
}

test('a floor-level legacy Spawn Point safely recovers Walk feet without editing its coordinates', () => {
    const { scene } = createWalkHarness({ walkMode: true, y: 5 });
    useWalkVrmOrigin(scene);
    const properties = { x: -0.04773102176304242, y: 0.019947832832071355,
        z: 8.284120658752116, yaw: 178.2811266146058 };
    const original = { ...properties };
    scene.walkColliders = new Map([['floor', {
        shape: 'box', center: { x: 0, y: -0.1, z: 0 },
        halfSize: { x: 10, y: 0.1, z: 10 }, solid: true, walkable: true
    }]]);
    const runtime = new SpaceSpawnPointComponentRuntime({
        grid: { modules: { get: id => id === 'core.scene' ? scene : null } },
        getComponent: () => ({ properties })
    });
    assert.equal(runtime.handleEvent('space-enter'), true);
    assert.equal(scene.camera.position.y, 1.7);
    assert.equal(scene.api.getPlayerPose().position.y, 0);
    assert.equal(scene.walkGrounded, true);
    assert.deepEqual(properties, original);
});

test('Walk enable recovers a nearby floor while reset refuses to lift through a solid ceiling', () => {
    const { scene } = createWalkHarness({ y: 0.02 });
    useWalkVrmOrigin(scene);
    scene.api.setWalkMode(true, { persist: false });
    assert.equal(scene.camera.position.y, 1.7);
    assert.equal(scene.walkGrounded, true);
    scene.camera.position.y = 0.02;
    scene.walkColliders = new Map([['ceiling', {
        shape: 'box', center: { x: 0, y: 1.5, z: 0 },
        halfSize: { x: 2, y: 0.1, z: 2 }, solid: true, walkable: true
    }]]);
    scene.api.resetMovement();
    assert.equal(scene.camera.position.y, 0.02);
    assert.equal(scene.walkGrounded, false);
});

test('jump escapes halfway through a walkable sofa but cannot create an air or wall jump', () => {
    const target = { tagName: 'CANVAS', closest: () => null };
    const sofa = { shape: 'box', center: { x: 0, y: 0.45, z: 0 },
        halfSize: { x: 2, y: 0.45, z: 2 }, solid: true, walkable: true };
    const make = (feet = 0.3, colliders = [sofa]) => {
        const { scene } = createWalkHarness({ walkMode: true });
        useWalkVrmOrigin(scene);
        scene.camera.position.y = feet + 1.7;
        scene.walkGrounded = false;
        scene.walkColliders = new Map(colliders.map((collider, index) => [index, collider]));
        return scene;
    };
    const embedded = make();
    assert.equal(embedded._onWalkUpAction({ code: 'Space', timeStamp: 100, target }), 'jump');
    assert.ok(Math.abs(embedded.api.getPlayerPose().position.y - 0.9) < 1e-9);
    embedded._updateWalkVertical(0.1);
    assert.ok(embedded.api.getPlayerPose().position.y > 0.9);
    const air = make(2);
    assert.equal(air._onWalkUpAction({ code: 'Space', timeStamp: 100, target }), 'tap');
    assert.equal(air.walkVerticalVelocity, 0);
    const wall = make(0.3, [{ ...sofa, walkable: false }]);
    assert.equal(wall._onWalkUpAction({ code: 'Space', timeStamp: 100, target }), 'tap');
    const ceiling = make(0.3, [sofa, { shape: 'box', center: { x: 0, y: 2.3, z: 0 },
        halfSize: { x: 2, y: 0.1, z: 2 }, solid: true, walkable: true }]);
    assert.equal(ceiling._onWalkUpAction({ code: 'Space', timeStamp: 100, target }), 'tap');
    assert.equal(ceiling.camera.position.y, 2);
    const oneWay = make(0.6, [{ ...sofa, solid: false }]);
    assert.equal(oneWay._onWalkUpAction({ code: 'Space', timeStamp: 100, target }), 'tap');
    oneWay._updateWalkVertical(0.05);
    assert.ok(oneWay.api.getPlayerPose().position.y < 0.6,
        'falling below a one-way top does not snap upward through it');
    const rising = make();rising.walkVerticalVelocity = 2;
    assert.equal(rising._onWalkUpAction({ code: 'Space', timeStamp: 100, target }), 'tap');
});

test('Scene consumes active space movement overrides without replacing saved viewer settings', () => {
    const { scene, keys, handleInput } = createWalkHarness({ walkMode: false, y: 6 });
    const originalGet = scene.grid.modules.get;
    const properties = { customMovementEnabled: true, movementSpeed: 2, sprintSpeed: 4,
        crouchSpeed: 1, flySpeed: 3, flySprintSpeed: 7, jumpSpeed: 8, gravity: 3,
        movementAcceleration: 100 };
    let enabled = true;
    scene.grid.modules.get = id => id === 'core.spaces' ? { api: {
        getActiveLayer: () => 2,
        getSpaceComponents: () => [{ type: 'space-users', enabled, properties }]
    } } : originalGet(id);
    assert.equal(getSceneMovementSettings(scene).flySpeed, 3);
    keys.forward = true;keys.sprint = true;handleInput(0.1);
    assert.ok(Math.abs(scene.velocity.z + 7) < 0.001);
    scene.walkMode = true;scene.walkGrounded = true;scene.velocity.set(0, 0, 0);
    scene.camera.position.y = WALK_CAMERA_HEIGHT;handleInput(0.1);
    assert.ok(Math.abs(scene.velocity.z + 4) < 0.001);
    const target = { tagName: 'CANVAS', closest: () => null };
    assert.equal(scene._onWalkUpAction({ code: 'Space', timeStamp: 100, target }), 'jump');
    assert.equal(scene.walkVerticalVelocity, 8);
    scene._updateWalkVertical(0.1);
    assert.ok(Math.abs(scene.walkVerticalVelocity - 7.7) < 1e-9);
    enabled = false;
    assert.equal(getSceneMovementSettings(scene).movementSpeed, 6);
    assert.equal(getSceneMovementSettings(scene).sprintSpeed, 15);
    assert.equal(scene.moveSpeed, 6);assert.equal(scene.sprintMultiplier, 2.5);
});


test('a grounded player can jump out after a thin walkable tabletop moves into the capsule', () => {
    const { scene } = createWalkHarness({ walkMode: true });
    useWalkVrmOrigin(scene);
    scene.camera.position.y = 1.7;
    scene.walkGrounded = true;
    scene.walkColliders = new Map([['tabletop', { shape: 'box',
        center: { x: 0, y: 1.1, z: 0 }, halfSize: { x: 2, y: 0.025, z: 2 },
        solid: true, walkable: true }]]);
    const target = { tagName: 'CANVAS', closest: () => null };
    assert.equal(scene._onWalkUpAction({ code: 'Space', timeStamp: 100, target }), 'jump');
    assert.ok(Math.abs(scene.api.getPlayerPose().position.y - 1.125) < 1e-9,
        'the higher overlapping top replaces stale floor support before jumping');
    scene._updateWalkVertical(0.1);
    assert.ok(scene.api.getPlayerPose().position.y > 1.125);
});


test('grid floor toggle removes every visual layer and Walk ground and preserves lighting policy', () => {
    const scene = createHarness();
    const owner = Symbol('grid');
    const texture = new THREE.Texture();
    const events = [];
    scene.grid = { modules: { emit: (name, value) => events.push({ name, value }) } };
    const appearance = { showGrid: true, showBackground: true, texture, surface: true };
    for (let index = 0; index < 2; index++) {
        SceneModule.api.applyGridAppearance.call(scene, owner, { ...appearance, floorEnabled: false });
        for (const mesh of [scene.gridHelper, scene.gridFloorBackground, scene.gridFloorTexture, scene.shadowCatcher]) {
            assert.equal(mesh.visible, false);
        }
        assert.equal(SceneModule.api.getGridFloorBounds.call(scene).floorEnabled, false);
        SceneModule.api.applyLighting.call(scene, Symbol('lighting'), { shadowCatcher: true });
        assert.equal(scene.shadowCatcher.visible, false, 'lighting edits cannot restore a disabled floor');
        SceneModule.api.applyGridAppearance.call(scene, owner, appearance);
        for (const mesh of [scene.gridHelper, scene.gridFloorBackground, scene.gridFloorTexture, scene.shadowCatcher]) {
            assert.equal(mesh.visible, true);
        }
    }
    assert.deepEqual(events.map(event => event.value.floorEnabled), [false, true, false, true]);
    SceneModule.api.applyLighting.call(scene, Symbol('lighting'), { shadowCatcher: false });
    SceneModule.api.applyGridAppearance.call(scene, owner, { floorEnabled: false });
    SceneModule.api.applyGridAppearance.call(scene, owner, appearance);
    assert.equal(scene.shadowCatcher.visible, false);
    const { scene: walk } = createWalkHarness({ walkMode: true });
    walk._gridFloorBounds = { floorEnabled: false };
    walk.camera.position.set(0, WALK_CAMERA_HEIGHT, 0);
    walk._updateWalkVertical(0.05);
    assert.equal(walk.walkGrounded, false);
    assert.ok(walk.camera.position.y < WALK_CAMERA_HEIGHT);
    SceneModule.api.resetGridAppearance.call(scene, owner);
    assert.equal(SceneModule.api.getGridFloorBounds.call(scene).floorEnabled, true);
    texture.dispose();
});

test('infinite grid follows each camera in whole repeats and restores the finite footprint', () => {
    const scene = createHarness();
    const owner = Symbol('floor');
    const appearance = { size: 12, tileCount: 6, circular: true, infinite: true, showBackground: true };
    const apply = () => SceneModule.api.applyGridAppearance.call(scene, owner, appearance);
    apply();
    assert.equal(scene.gridHelper.visible, false);
    assert.equal(scene.infiniteGridLines.visible, true);
    assert.equal(scene._gridFloorBounds.circular, false);
    const camera = new THREE.PerspectiveCamera();
    for (const x of [1e9, -1e12, -7]) {
        camera.position.set(x, 2, 15);
        camera.updateMatrixWorld();
        for (const layer of [scene.infiniteGridLines, scene.gridFloorBackground, scene.gridFloorTexture, scene.shadowCatcher]) {
            assert.equal(layer.geometry, scene.gridFloorGeometry);
            assert.equal(layer.frustumCulled, false);
            layer.onBeforeRender(null, scene.scene, camera);
            assert.equal(layer.position.x, Math.round(x / 12) * 12);
            assert.equal(layer.position.z, 12);
        }
    }
    const { scene: walk } = createWalkHarness({ walkMode: true });
    walk._gridFloorBounds = scene._gridFloorBounds;
    walk.camera.position.set(-1e12, WALK_CAMERA_HEIGHT, 15);
    walk._updateWalkVertical(0.05);
    assert.equal(walk.walkGrounded, true);
    appearance.infinite = false;
    apply();
    assert.equal(scene.infiniteGridLines, null);
    assert.equal(scene.gridHelper.visible, true);
    assert.equal(scene.gridFloorGeometry.type, 'CircleGeometry');
    assert.equal(scene.gridFloorBackground.position.x, 0);
    assert.equal(scene.gridFloorBackground.frustumCulled, true);
    walk._gridFloorBounds = scene._gridFloorBounds;
    walk._updateWalkVertical(0.05);
    assert.equal(walk.walkGrounded, false);
});
