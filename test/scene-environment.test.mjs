import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import SceneModule, {
    DEFAULT_SCENE_BACKGROUND_COLOR,
    DEFAULT_SCENE_LIGHTING,
    normalizeSceneColor,
    normalizeSceneLighting
} from '../src/modules/core/scene/index.js';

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
    return {
        scene: new THREE.Scene(),
        hemisphereLight,
        directionalLight,
        _lightingOwner: null,
        _backgroundOwner: null
    };
}

function colorHex(color) {
    return `#${color.getHexString()}`;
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
});
test('scene lighting normalization accepts safe inputs and contains invalid values', () => {
    assert.equal(normalizeSceneColor('#abc'), '#aabbcc');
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
        directionalPosition: { x: 4, y: 5, z: 6 }
    }), true);
    assert.equal(SceneModule.api.resetLighting.call(scene, oldOwner), false);
    assert.equal(colorHex(scene.hemisphereLight.color), '#445566');
    assert.deepEqual(scene.directionalLight.position.toArray(), [4, 5, 6]);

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
        color: '#123456'
    }), true);
    assert.equal(colorHex(scene.scene.background), '#123456');

    assert.equal(SceneModule.api.applyBackground.call(scene, oldOwner, {
        color: '#123456',
        texture
    }), true);
    assert.equal(scene.scene.background, texture);

    assert.equal(SceneModule.api.applyBackground.call(scene, newOwner, {
        color: '#654321'
    }), true);
    assert.equal(SceneModule.api.resetBackground.call(scene, oldOwner), false);
    assert.equal(colorHex(scene.scene.background), '#654321');

    assert.equal(SceneModule.api.resetBackground.call(scene, newOwner), true);
    assert.equal(colorHex(scene.scene.background), DEFAULT_SCENE_BACKGROUND_COLOR);
    assert.equal(disposeCalls, 0, 'the scene borrows textures and must not dispose them');
});
