// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { XRLocomotion, readXRController } from '../src/modules/core/webxr/XRLocomotion.js';

class Offset {
    constructor(position, orientation) {
        this.matrix = new THREE.Matrix4().compose(
            new THREE.Vector3(position.x, position.y, position.z),
            new THREE.Quaternion(orientation.x, orientation.y, orientation.z, orientation.w),
            new THREE.Vector3(1, 1, 1)
        );
    }
}

class ReferenceSpace {
    constructor(matrix = new THREE.Matrix4()) { this.matrix = matrix; }
    getOffsetReferenceSpace(offset) {
        return new ReferenceSpace(this.matrix.clone().multiply(offset.matrix));
    }
}

function controller(hand, x = 0, y = 0) {
    return {
        handedness: hand, targetRayMode: 'tracked-pointer',
        gamepad: { mapping: 'xr-standard', axes: [0, 0, x, y], buttons: Array.from({ length: 6 }, () => ({ pressed: false })) }
    };
}

function harness(t, options = {}) {
    const previous = globalThis.XRRigidTransform;
    globalThis.XRRigidTransform = Offset;
    t.after(() => { globalThis.XRRigidTransform = previous; });
    const physicalPosition = new THREE.Vector3(0, 1.7, 0);
    const physicalRotation = new THREE.Quaternion();
    const base = new ReferenceSpace();
    const frame = {
        getViewerPose(reference) {
            if (this.lost) return null;
            const matrix = reference.matrix.clone().invert().multiply(
                new THREE.Matrix4().compose(physicalPosition, physicalRotation, new THREE.Vector3(1, 1, 1))
            );
            const position = new THREE.Vector3(), orientation = new THREE.Quaternion();
            matrix.decompose(position, orientation, new THREE.Vector3());
            return { transform: { position, orientation } };
        }
    };
    const session = { visibilityState: 'visible', inputSources: [controller('left'), controller('right')] };
    const scene = { moveSpeed: 2, walkColliders: new Map(), ...options.scene };
    const locomotion = new XRLocomotion({ ...options, scene });
    let reference = Number.isFinite(options.worldHeadY)
        ? new ReferenceSpace(new THREE.Matrix4().makeTranslation(0, physicalPosition.y - options.worldHeadY, 0))
        : base;
    const step = (dt = 0.05) => {
        reference = locomotion.update(frame, reference, base, dt, session);
        return frame.getViewerPose(reference)?.transform;
    };
    step(0);
    return { physicalPosition, physicalRotation, frame, base, session, scene, locomotion, step,
        pose: () => frame.getViewerPose(reference).transform, reference: () => reference };
}

const near = (a, b, epsilon = 1e-8) => assert.ok(Math.abs(a - b) < epsilon, `${a} != ${b}`);

test('xr-standard mapping uses handedness and thumbstick slots without guessing raw pads or hand pinch', () => {
    const source = controller('left');
    source.gamepad.axes = [1, -1, 0, 0];
    assert.deepEqual(readXRController(source).stick, { x: 0, y: 0 });
    source.gamepad.axes = [0, 0, NaN, Infinity];
    assert.deepEqual(readXRController(source).stick, { x: 0, y: 0 });
    source.gamepad.mapping = '';
    assert.equal(readXRController(source), null);
    source.gamepad.mapping = 'xr-standard';
    source.hand = {};
    assert.equal(readXRController(source), null);
});

test('left stick moves along horizontal head heading and physical room movement does not accumulate', t => {
    const h = harness(t);
    h.physicalRotation.setFromEuler(new THREE.Euler(Math.PI / 5, Math.PI / 2, 0, 'YXZ'));
    h.session.inputSources.reverse();
    h.session.inputSources.find(s => s.handedness === 'left').gamepad.axes[3] = -1;
    h.step();
    near(h.pose().position.x, -0.1);
    near(h.pose().position.y, 1.7);
    near(h.pose().position.z, 0);
    h.session.inputSources = [];
    h.physicalPosition.x += 0.6;
    const expected = h.pose().position.clone();
    for (let i = 0; i < 30; i++) h.step();
    near(h.pose().position.distanceTo(expected), 0);
    h.physicalPosition.y = 1;
    for (let i = 0; i < 30; i++) h.step();
    near(h.pose().position.y, 1);
});

test('snap turn pivots around the head, requires neutral between snaps, and ignores held connect', t => {
    const h = harness(t, { mode: 'fly' });
    h.physicalPosition.set(2, 1.7, 3);
    h.session.inputSources[1] = controller('right');
    const right = h.session.inputSources[1];
    right.gamepad.axes[2] = 1;
    h.step();
    near(h.pose().orientation.y, 0);
    right.gamepad.axes[2] = 0;
    h.step();
    right.gamepad.axes[2] = 1;
    const start = h.pose().position.clone();
    h.step();
    near(h.pose().position.distanceTo(start), 0);
    near(new THREE.Euler().setFromQuaternion(h.pose().orientation, 'YXZ').y, -Math.PI / 6);
    for (let i = 0; i < 30; i++) h.step();
    near(new THREE.Euler().setFromQuaternion(h.pose().orientation, 'YXZ').y, -Math.PI / 6);
    right.gamepad.axes[2] = 0;
    h.step();
    right.gamepad.axes[2] = 1;
    h.step();
    near(new THREE.Euler().setFromQuaternion(h.pose().orientation, 'YXZ').y, -Math.PI / 3);
});

test('face buttons toggle flight and panel only on rising edge, including disconnect and visibility changes', t => {
    let panels = 0;
    const modes = [];
    const h = harness(t, { onTogglePanel: () => panels++, onModeChanged: mode => modes.push(mode) });
    h.session.inputSources = [controller('left'), controller('right')];
    const [left, right] = h.session.inputSources;
    left.gamepad.buttons[4].pressed = right.gamepad.buttons[4].pressed = true;
    h.step();
    assert.equal(h.locomotion.mode, 'walk');
    assert.equal(panels, 0);
    left.gamepad.buttons[4].pressed = right.gamepad.buttons[4].pressed = false;
    h.step();
    left.gamepad.buttons[4].pressed = right.gamepad.buttons[4].pressed = true;
    h.step();
    h.step();
    assert.deepEqual(modes, ['fly']);
    assert.equal(panels, 1);
    h.session.visibilityState = 'visible-blurred';
    h.step();
    h.session.visibilityState = 'visible';
    h.step();
    h.session.inputSources = [];
    h.step();
    h.session.inputSources = [left, right];
    h.step();
    assert.deepEqual(modes, ['fly']);
    assert.equal(panels, 1);
});

test('flight supports vertical travel, clamps frame hitches, and stops on pose loss or system overlays', t => {
    const h = harness(t, { mode: 'fly' });
    h.session.inputSources[1].gamepad.axes[3] = -1;
    h.step(12);
    near(h.pose().position.y, 1.8);
    h.session.visibilityState = 'visible-blurred';
    h.step();
    near(h.pose().position.y, 1.8);
    h.session.visibilityState = 'visible';
    h.frame.lost = true;
    const ref = h.reference();
    h.step();
    assert.equal(h.reference(), ref);
    h.frame.lost = false;
    h.session.inputSources = [];
    h.step();
    near(h.pose().position.y, 1.8);
});

test('held movement requires stick neutral after reconnect or focus loss', t => {
    const h = harness(t, { mode: 'fly' });
    const left = controller('left', 0, -1);
    h.session.inputSources = [left];
    h.step();
    near(h.pose().position.z, 0);
    left.gamepad.axes[3] = 0;
    h.step();
    left.gamepad.axes[3] = -1;
    h.step();
    near(h.pose().position.z, -0.1);
    h.session.visibilityState = 'visible-blurred';
    h.step();
    h.session.visibilityState = 'visible';
    h.step();
    near(h.pose().position.z, -0.1);
    left.gamepad.axes[3] = 0;
    h.step();
    left.gamepad.axes[3] = -1;
    h.step();
    near(h.pose().position.z, -0.2);
});

test('walking collides with shared solids and falls beyond the finite Grid floor', t => {
    const h = harness(t, { scene: { _gridFloorBounds: { floorEnabled: true, size: 2, circular: false } } });
    h.scene.walkColliders.set('wall', { shape: 'box', center: { x: 0, y: 1, z: -0.7 }, halfSize: { x: 2.5, y: 1, z: 0.05 }, solid: true, walkable: false });
    h.session.inputSources[0].gamepad.axes[3] = -1;
    for (let i = 0; i < 30; i++) h.step();
    assert.ok(h.pose().position.z > -0.4);
    near(h.pose().position.y, 1.7);
    h.scene.walkColliders.clear();
    for (let i = 0; i < 40; i++) h.step();
    assert.ok(h.pose().position.z < -2);
    assert.ok(h.pose().position.y < 1.7);
    assert.equal(h.locomotion.grounded, false);
});

test('space movement policy supplies speed and gravity without mutating desktop walk mode', t => {
    const h = harness(t, { mode: 'fly', scene: { walkMode: false, grid: { modules: {
        get: () => ({ api: { getActiveLayer: () => 0, getSpaceComponents: () => [{ type: 'space-users', properties: {
            customMovementEnabled: true, flySpeed: 4
        } }] } })
    } } } });
    h.session.inputSources[0].gamepad.axes[3] = -1;
    h.step();
    near(h.pose().position.z, -0.2);
    assert.equal(h.scene.walkMode, false);
});

test('entering walk recovers a low desktop eye height onto clear support once', t => {
    const h = harness(t, { worldHeadY: 1.1 });
    near(h.pose().position.y, 1.7);
    assert.equal(h.locomotion.grounded, true);
    for (let i = 0; i < 20; i++) h.step();
    near(h.pose().position.y, 1.7);
});

test('switching flight to walk recovers feet below a floor when the actual head is above it', t => {
    const h = harness(t, { mode: 'fly', worldHeadY: 1.1 });
    near(h.pose().position.y, 1.1);
    h.locomotion.setMode('walk');
    h.step();
    near(h.pose().position.y, 1.7);
    assert.equal(h.locomotion.grounded, true);
});

test('walk recovery never raises a below-floor head through its underside', t => {
    const h = harness(t, { mode: 'fly', worldHeadY: -0.1 });
    h.locomotion.setMode('walk');
    h.step();
    assert.ok(h.pose().position.y < -0.1);
    assert.equal(h.locomotion.grounded, false);
});

test('walk recovery refuses a low ceiling in the proposed upward head path', t => {
    const ceiling = { shape: 'box', center: { x: 0, y: 2, z: 0 },
        halfSize: { x: 2, y: 0.5, z: 2 }, solid: true, walkable: true };
    const h = harness(t, { mode: 'fly', worldHeadY: 1.1,
        scene: { walkColliders: new Map([['ceiling', ceiling]]) } });
    h.locomotion.setMode('walk');
    h.step();
    assert.ok(h.pose().position.y < 1.1);
    assert.equal(h.locomotion.grounded, false);
    h.scene.walkColliders.clear();
    h.step();
    assert.ok(h.pose().position.y < 1.1, 'recovery is not retried each frame');
});

function spacePolicyScene(properties, extra = []) {
    const component = { type: 'space-users', properties };
    const state = { layer: 0, enabled: true };
    const scene = { grid: { modules: {
        getState: () => state.enabled ? 'active' : 'disabled',
        get: id => id === 'core.spaces' ? { api: {
            getActiveLayer: () => state.layer,
            getSpaceComponents: layer => layer === 0 ? [component, ...extra] : []
        } } : null
    } } };
    return { scene, state, component };
}

test('XR mode enforcement applies on entry, API/button changes, and live active-space policy changes', t => {
    const policy = spacePolicyScene({ enforceMode: 'walk' });
    const h = harness(t, { mode: 'fly', scene: policy.scene });
    assert.equal(h.locomotion.mode, 'walk');
    assert.equal(h.locomotion.setMode('fly'), false);
    h.session.inputSources[1].gamepad.buttons[4].pressed = true;
    h.step();
    assert.equal(h.locomotion.mode, 'walk');
    policy.component.properties.enforceMode = 'fly';
    h.step();
    assert.equal(h.locomotion.mode, 'fly');
    assert.equal(h.locomotion.setMode('walk'), false);
    policy.component.properties.enforceMode = 'walk';
    h.step();
    policy.state.layer = 1;
    h.step();
    assert.equal(h.locomotion.mode, 'fly', 'overlay rule must not enforce on another active space');
    policy.state.layer = 0;
    h.step();
    policy.component.enabled = false;
    h.step();
    assert.equal(h.locomotion.mode, 'fly');
    policy.component.enabled = true;
    h.step();
    policy.state.enabled = false;
    h.step();
    assert.equal(h.locomotion.mode, 'fly');
});

test('XR falling returns head and shared reference space to authored spawn despite teleport restrictions', t => {
    const policy = spacePolicyScene({ fallResetEnabled: true, fallResetDistance: 2,
        disableTeleport: true }, [{ type: 'space-spawn-point', properties: { x: 3, y: 5, z: 7, yaw: 90 } }]);
    const h = harness(t, { scene: policy.scene, worldHeadY: -3 });
    h.step();
    near(h.pose().position.x, 3);
    near(h.pose().position.y, 5);
    near(h.pose().position.z, 7);
    near(new THREE.Euler().setFromQuaternion(h.pose().orientation, 'YXZ').y, Math.PI / 2);
    assert.equal(h.locomotion.verticalVelocity, 0);
});

test('XR fall reset ignores flight, disabled recovery, and inactive-layer rules', t => {
    for (const scenario of ['flight', 'disabled', 'inactive']) {
        const policy = spacePolicyScene({ fallResetEnabled: scenario !== 'disabled', fallResetDistance: 2 });
        if (scenario === 'inactive') policy.state.layer = 1;
        const h = harness(t, { mode: scenario === 'flight' ? 'fly' : 'walk', scene: policy.scene, worldHeadY: -3 });
        h.step();
        assert.ok(h.pose().position.y <= -3);
    }
});

test('XR fall recovery uses the desktop default destination when no spawn is enabled', t => {
    const policy = spacePolicyScene({ fallResetEnabled: true, fallResetDistance: 2 },
        [{ type: 'space-spawn-point', enabled: false, properties: { x: 99, y: 99, z: 99 } }]);
    const h = harness(t, { scene: policy.scene, worldHeadY: -3 });
    h.step();
    near(h.pose().position.x, 0);
    near(h.pose().position.y, 5);
    near(h.pose().position.z, 10);
});
