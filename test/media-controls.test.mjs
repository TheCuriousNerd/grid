// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import * as THREE from 'three';
import {
    MediaControls,
    VOLUME_HIDE_DELAY_MS
} from '../src/modules/core/files/MediaControls.js';
import { FileEntity } from '../src/modules/core/files/entities/FileEntity.js';

function installBrowserStubs(t) {
    const previousDocument = globalThis.document;
    const previousWindow = globalThis.window;
    const listeners = new Map();

    globalThis.document = {
        createElement(tagName) {
            assert.equal(tagName, 'canvas');
            return {
                width: 0,
                height: 0,
                getContext: () => ({
                    clearRect() {},
                    fillText() {},
                    font: '',
                    fillStyle: '',
                    textAlign: '',
                    textBaseline: ''
                })
            };
        }
    };
    globalThis.window = {
        innerWidth: 1280,
        innerHeight: 720,
        addEventListener(type, handler) { listeners.set(type, handler); },
        removeEventListener(type, handler) {
            if (listeners.get(type) === handler) listeners.delete(type);
        }
    };

    t.after(() => {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });
    return listeners;
}

test('video sound control reveals, adjusts, times out, and closes on look-away', (t) => {
    installBrowserStubs(t);
    const volumes = [];
    const commits = [];
    const controls = new MediaControls(null, 'video-1', {
        width: 0.94,
        initialVolume: 0.75,
        onVolume: (volume) => volumes.push(volume),
        onVolumeCommit: (volume) => commits.push(volume)
    });
    t.after(() => controls.dispose());
    controls.group.updateMatrixWorld(true);

    assert.equal(controls.hasVolumeControl, true);
    assert.equal(controls.volumePopover.visible, false);
    const button = controls.group.children.find(
        (child) => child.userData.mediaAction === 'volume-toggle'
    );
    assert.ok(button);
    assert.equal(controls.handleMouseDown(button), true);
    assert.equal(controls.volumePopover.visible, true);

    const midpoint = controls.volumeTrack.localToWorld(new THREE.Vector3());
    assert.equal(controls.handleMouseDown(controls.volumeTrack, midpoint), true);
    assert.ok(Math.abs(volumes.at(-1) - 0.5) < 1e-12);
    controls._onVolumeUp();
    assert.ok(Math.abs(commits.at(-1) - 0.5) < 1e-12);

    const lastInteraction = controls._volumeLastInteraction;
    controls.updateTransientState(lastInteraction + VOLUME_HIDE_DELAY_MS - 1);
    assert.equal(controls.volumePopover.visible, true);
    controls.updateTransientState(lastInteraction + VOLUME_HIDE_DELAY_MS);
    assert.equal(controls.volumePopover.visible, false);

    controls.showVolumeSlider();
    controls.handleLookAway();
    assert.equal(controls.volumePopover.visible, false);
});

test('audio controls expose the same sound button and volume slider as video', (t) => {
    installBrowserStubs(t);
    const volumes = [];
    const controls = new MediaControls(null, 'audio-1', {
        width: 0.62,
        initialVolume: 0.6,
        onVolume: (volume) => volumes.push(volume)
    });
    t.after(() => controls.dispose());
    controls.group.updateMatrixWorld(true);

    assert.equal(controls.hasVolumeControl, true);
    const button = controls.group.children.find(
        (child) => child.userData.mediaAction === 'volume-toggle'
    );
    assert.ok(button);
    assert.equal(controls.handleMouseDown(button), true);
    assert.equal(controls.volumePopover.visible, true);

    const midpoint = controls.volumeTrack.localToWorld(new THREE.Vector3());
    assert.equal(controls.handleMouseDown(controls.volumeTrack, midpoint), true);
    assert.ok(Math.abs(volumes.at(-1) - 0.5) < 1e-12);
});

test('audio file entities wire and hot-refresh their shared volume control', (t) => {
    installBrowserStubs(t);
    const commits = [];
    const entity = Object.create(FileEntity.prototype);
    entity.id = 'audio-object';
    entity.mediaKind = 'audio';
    entity.data = { volume: 0.6 };
    entity.grid = {
        modules: {
            get: (id) => id === 'core.spaces'
                ? { api: { commitEntityTransform: (entityId) => commits.push(entityId) } }
                : null
        }
    };
    const root = new THREE.Group();
    t.after(() => entity.mediaControls?.dispose());

    entity._buildMediaControls(root, { width: 0.62, y: 0.02, z: 0.36 });
    assert.equal(entity.mediaControls.hasVolumeControl, true);
    entity.mediaControls._setVolume(0.25);
    assert.equal(entity.data.volume, 0.25);
    entity.mediaControls.onVolumeCommit(0.25);
    assert.deepEqual(commits, [entity.id]);

    entity.mediaControls.dispose();
    const stale = new MediaControls(entity.grid, entity.id, { width: 0.62 });
    root.add(stale.group);
    entity.mediaControls = stale;
    assert.equal(entity.refreshMediaControls(), true);
    assert.equal(entity.mediaControls.hasVolumeControl, true);
    assert.deepEqual(entity.mediaControls.group.position.toArray(), [0, 0.02, 0.36]);
});

test('time readout cannot erase the translucent control background at oblique angles', (t) => {
    installBrowserStubs(t);
    const controls = new MediaControls(null, 'audio-1', {
        width: 0.62,
        onVolume() {}
    });
    t.after(() => controls.dispose());

    assert.equal(controls.panel.material.transparent, true);
    assert.equal(controls.panel.material.depthWrite, false);
    assert.equal(controls.timeLabel.material.transparent, true);
    assert.equal(controls.timeLabel.material.depthWrite, false);
    assert.ok(controls.timeLabel.renderOrder > controls.panel.renderOrder,
        'the translucent backing always draws before the transparent time canvas');
});

test('opened volume slider raycasts in front of the overlapping video surface', (t) => {
    installBrowserStubs(t);
    const controls = new MediaControls(null, 'video-1', { width: 0.94, onVolume() {} });
    t.after(() => controls.dispose());
    const root = new THREE.Group();
    const screen = new THREE.Mesh(
        new THREE.PlaneGeometry(0.88, 0.495),
        new THREE.MeshBasicMaterial()
    );
    screen.position.z = 0.028;
    screen.userData.entityId = 'video-1';
    root.add(screen);
    controls.group.position.set(0, -0.375, 0.01);
    root.add(controls.group);
    controls.showVolumeSlider();
    root.updateMatrixWorld(true);

    const camera = new THREE.PerspectiveCamera(75, 1, 0.1, 100);
    camera.position.z = 2;
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);
    const point = controls.volumeTrack.getWorldPosition(new THREE.Vector3()).project(camera);
    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(new THREE.Vector2(point.x, point.y), camera);
    const clickables = [];
    root.traverseVisible((object) => {
        if (object.isMesh && object.userData.entityId) clickables.push(object);
    });

    const first = raycaster.intersectObjects(clickables, false)[0]?.object;
    assert.equal(first?.userData.mediaAction, 'volume');
});

test('media scrub planes keep using the active authored interaction camera', (t) => {
    installBrowserStubs(t);
    const navigation = new THREE.PerspectiveCamera(75, 1280 / 720, 0.1, 100);
    navigation.position.set(-2, 0, 2);
    navigation.lookAt(-2, 0, 0);
    navigation.updateMatrixWorld(true);
    const authored = new THREE.PerspectiveCamera(75, 1280 / 720, 0.1, 100);
    authored.position.set(2, 0, 2);
    authored.lookAt(0, 0, 0);
    authored.updateMatrixWorld(true);
    const scene = {
        camera: navigation,
        api: { getInteractionCamera: () => authored }
    };
    const controls = new MediaControls({
        modules: { get: (id) => id === 'core.scene' ? scene : null }
    }, 'video-authored-camera', { width: 0.94 });
    t.after(() => controls.dispose());
    controls.group.updateMatrixWorld(true);

    const point = controls._raycastControlPlane(
        controls.track,
        window.innerWidth / 2,
        window.innerHeight / 2
    );
    assert.ok(point);
    const origin = controls.track.getWorldPosition(new THREE.Vector3());
    const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(
        controls.track.getWorldQuaternion(new THREE.Quaternion())
    );
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, origin);
    const intersect = (camera) => {
        const raycaster = new THREE.Raycaster();
        raycaster.setFromCamera(new THREE.Vector2(0, 0), camera);
        return raycaster.ray.intersectPlane(plane, new THREE.Vector3());
    };
    const authoredPoint = intersect(authored);
    const navigationPoint = intersect(navigation);
    assert.ok(point.distanceTo(authoredPoint) < 1e-9,
        'drag intersection follows the authored camera center ray');
    assert.ok(point.distanceTo(navigationPoint) > 0.5,
        'the stale navigation camera produces a materially different drag point');
});
