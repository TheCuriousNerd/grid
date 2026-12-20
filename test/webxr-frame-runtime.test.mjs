// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import WebXRModule from '../src/modules/core/webxr/index.js';
import SceneModule from '../src/modules/core/scene/index.js';

test('walking entry aligns physical floor with player feet instead of a shorter desktop eye height', t => {
    const previous = globalThis.XRRigidTransform;
    globalThis.XRRigidTransform = class {
        constructor(position, orientation) {
            this.matrix = new THREE.Matrix4().compose(
                new THREE.Vector3(position.x, position.y, position.z),
                new THREE.Quaternion(orientation.x, orientation.y, orientation.z, orientation.w),
                new THREE.Vector3(1, 1, 1));
        }
    };
    t.after(() => { globalThis.XRRigidTransform = previous; });
    const physical = new THREE.Matrix4().makeTranslation(0, 1.7, 0);
    let offset;
    const instance = {
        entryCameraState: {
            desiredWorldPosition: new THREE.Vector3(4, 1.1, 3),
            desiredWorldYaw: new THREE.Quaternion(), desiredFloorY: 0
        },
        baseReferenceSpace: { getOffsetReferenceSpace: value => { offset = value.matrix; return {}; } },
        renderer: { xr: { setReferenceSpace() {} } },
        _emitStatus() {}
    };
    assert.equal(WebXRModule._calibrateReferenceSpace.call(instance, {
        getViewerPose: () => ({ transform: { matrix: physical.elements } })
    }), true);
    const head = new THREE.Vector3().setFromMatrixPosition(offset.invert().multiply(physical));
    assert.deepEqual(head.toArray(), [4, 1.7, 3]);
});

function runtime() {
    const events = [];
    const referenceSpace = { id: 'rendered-space' };
    const nextSpace = { id: 'next-space' };
    const frame = { id: 'xr-frame' };
    const instance = {
        ...WebXRModule,
        referenceSpace,
        baseReferenceSpace: { id: 'local-floor' },
        session: { visibilityState: 'visible' },
        lastFrameTime: 1000,
        currentFrame: null,
        _calibrateReferenceSpace: () => false,
        _prepareXRFrameInput: () => events.push('clear-desktop'),
        _syncTrackedCamera: () => events.push('head'),
        renderer: { xr: { setReferenceSpace: space => events.push(['renderer-space', space]) } },
        interactions: { setReferenceSpace: space => events.push(['interaction-space', space]) },
        panel: {
            setReferenceSpace: space => events.push(['panel-space', space]),
            toggle: inputFrame => events.push(['toggle-panel', inputFrame])
        },
        avatarTracking: { update: (inputFrame, space) => events.push(['avatar', inputFrame, space]) },
        locomotion: {
            update(inputFrame, space, base, dt, session) {
                events.push(['locomotion', inputFrame, space, base, dt, session]);
                return nextSpace;
            }
        }
    };
    return { instance, events, referenceSpace, nextSpace, frame };
}

test('immersive frames render and sample poses in one space before applying locomotion', () => {
    const { instance, events, referenceSpace, nextSpace, frame } = runtime();
    instance.pendingPanelToggle = true;
    instance._stepImmersiveFrame(2000, frame, (time, inputFrame) => {
        assert.equal(time, 2000);
        assert.equal(inputFrame, frame);
        assert.equal(instance.currentFrame, frame);
        assert.equal(instance.referenceSpace, referenceSpace);
        events.push('engine-step');
    });
    assert.deepEqual(events.slice(0, 5), [
        'clear-desktop', 'head', ['toggle-panel', frame], ['avatar', frame, referenceSpace], 'engine-step'
    ]);
    assert.deepEqual(events[5], ['locomotion', frame, referenceSpace,
        instance.baseReferenceSpace, 0.05, instance.session]);
    assert.deepEqual(events.slice(6), [
        ['renderer-space', nextSpace], ['interaction-space', nextSpace], ['panel-space', nextSpace]
    ]);
    assert.equal(instance.referenceSpace, nextSpace);
    assert.equal(instance.currentFrame, null);
    assert.equal(instance.pendingPanelToggle, false);
});

test('ordinary renderer callbacks without an XRFrame cannot advance the engine', () => {
    const { instance, events } = runtime();
    instance._stepImmersiveFrame(2000, undefined, () => assert.fail('desktop callback stepped XR'));
    assert.deepEqual(events, []);
    assert.equal(instance.lastFrameTime, 1000);
});

test('calibration waits until Three has sampled the aligned eye cameras', () => {
    const { instance, events, frame, nextSpace } = runtime();
    instance._calibrateReferenceSpace = () => {
        instance.referenceSpace = nextSpace;
        return true;
    };
    instance._stepImmersiveFrame(1100, frame, () => assert.fail('rendered stale eye matrices'));
    assert.deepEqual(events, [['panel-space', nextSpace]]);
    assert.equal(instance.lastFrameTime, 1100);
    assert.equal(instance.currentFrame, null);
});

test('engine exceptions release the transient XRFrame and do not advance the origin', () => {
    const { instance, events, referenceSpace, frame } = runtime();
    assert.throws(() => instance._stepImmersiveFrame(1010, frame, () => {
        throw new Error('module failure');
    }), /module failure/);
    assert.equal(instance.currentFrame, null);
    assert.equal(instance.referenceSpace, referenceSpace);
    assert.equal(events.some(event => event[0] === 'locomotion'), false);
});

test('dependency teardown during an engine tick prevents stale locomotion and clears pose owners', () => {
    const { instance, events, referenceSpace, frame } = runtime();
    instance.panel.destroy = () => events.push('panel-destroy');
    instance.avatarTracking.destroy = () => events.push('tracking-destroy');
    instance.locomotion.destroy = () => events.push('locomotion-destroy');
    instance._stepImmersiveFrame(1010, frame, () => instance._releaseImmersiveControls());
    assert.equal(instance.referenceSpace, referenceSpace);
    assert.equal(instance.panel, null);
    assert.equal(instance.avatarTracking, null);
    assert.equal(instance.locomotion, null);
    assert.equal(instance.currentFrame, null);
    assert.equal(instance.lastFrameTime, null);
    assert.deepEqual(events.slice(-3), ['panel-destroy', 'tracking-destroy', 'locomotion-destroy']);
});

test('tracked head updates the navigation camera before avatar presence samples it', () => {
    const camera = new THREE.PerspectiveCamera();
    const scene = { camera, spatialPlayerYaw: 0 };
    const rotation = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.2, 0.7, -0.1, 'YXZ'));
    const matrix = new THREE.Matrix4().compose(new THREE.Vector3(4, 2, -3), rotation,
        new THREE.Vector3(1, 1, 1));
    const instance = {
        referenceSpace: {},
        grid: { modules: { get: id => id === 'core.scene' ? scene : null } }
    };
    assert.equal(WebXRModule._syncTrackedCamera.call(instance, {
        getViewerPose(space) {
            assert.equal(space, instance.referenceSpace);
            return { transform: { matrix: matrix.elements } };
        }
    }), true);
    assert.deepEqual(camera.position.toArray(), [4, 2, -3]);
    assert.ok(camera.quaternion.angleTo(rotation) < 1e-7);
    assert.ok(Math.abs(scene.spatialPlayerYaw - 0.7) < 1e-10);
});

test('desktop input polling cannot move the camera while WebXR owns navigation', () => {
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(1, 2, 3);
    SceneModule.handleInput.call({
        camera,
        renderer: { xr: { isPresenting: true } },
        _reconcileExternalThirdPersonCameraChange() { assert.fail('desktop input ran during XR'); }
    }, 0.016);
    assert.deepEqual(camera.position.toArray(), [1, 2, 3]);
});
