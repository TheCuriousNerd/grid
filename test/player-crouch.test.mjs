// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import Scene, { getFirstPersonCameraHeight, WALK_CROUCH_HEIGHT } from '../src/modules/core/scene/index.js';
import { SpatialQueryService } from '../src/modules/core/physics/SpatialQueryService.js';
import { CapsuleCharacterController } from '../src/modules/core/physics/CharacterController.js';
import { InputController } from '../src/modules/core/input/InputController.js';
import { normalizeAvatarMotion, playerAvatarMotion } from '../shared/avatar-model.js';

function harness(t, { first = false, physics = false } = {}) {
    const oldWindow = globalThis.window;
    globalThis.window = { addEventListener() {}, removeEventListener() {} };
    const input = new InputController();
    t.after(() => { input.dispose(); globalThis.window = oldWindow; });
    const query = new SpatialQueryService();
    const controllers = new Map(), owner = Symbol('walk');
    const api = {
        overlapCapsule: options => query.overlapCapsule(options),
        createController(token, options) {
            controllers.get(options.id)?.destroy();
            controllers.set(options.id, new CapsuleCharacterController(query, { ...options, ownerToken: token }));
        },
        getControllerState: (_token, id) => controllers.get(id)?.getState(),
        updateController(token, id, patch) {
            const c = controllers.get(id);
            this.createController(token, { id, ...c.getState(), radius: c.radius, ...patch });
            return true;
        },
        moveController: (_token, id, delta, options) => controllers.get(id).move(delta, options),
        setControllerVelocity: (_token, id, velocity) => controllers.get(id).setVelocity(velocity)
    };
    const s = Object.assign(Object.create(Scene), {
        camera: new THREE.PerspectiveCamera(), cameraMode: first ? 'first' : 'third',
        thirdPersonPlayerPosition: new THREE.Vector3(), viewMode: 'spatial',
        walkMode: true, walkGrounded: true, walkVerticalVelocity: 0,
        crouching: false, crouchAmount: 0, crouchToggle: false,
        velocity: new THREE.Vector3(), walkColliders: new Map(),
        avatarCameraKey: 'disc', thirdPersonPositionOffset: { x: 0, y: 0, z: 3 },
        _walkPhysicsControllerOwnerToken: owner, _walkPhysicsControllerId: 'test-walk',
        _ensureWalkPhysicsBridge: () => physics ? api : null,
        _syncThirdPersonCamera() {}, _updateTargetingReticleVisibility() {},
        _walkInputApi: null, _lastWalkUpTapAt: null, _lastWalkUpTapCode: null,
        grid: { modules: { get: id => id === 'core.input' ? { api: input } : null, emit() {} } }
    });
    s.camera.position.y = first ? getFirstPersonCameraHeight(true, s) : 3;
    s._walkUpHandler = e => s._onWalkUpAction(e);
    s._walkDownHandler = e => s._onWalkDownAction(e);
    s.api = { toggleWalkMode: () => { s.walkMode = !s.walkMode; } };
    s._bindWalkInput();
    t.after(() => { s._unbindWalkInput(); for (const c of controllers.values()) c.destroy(); });
    const step = () => s._updateCrouch(1 / 60, input.keys.down);
    return { s, input, query, api, controllers, step };
}

test('holding Z crouches only on the ground, eases the eye, preserves feet, and releases after focus loss', t => {
    const { s, input, step } = harness(t, { first: true });
    input.onKeyDown({ code: 'KeyZ' }); step();
    assert.equal(s.crouching, true);
    assert.ok(s.camera.position.y < 0.3 && s.camera.position.y > 0.22);
    for (let i = 0; i < 90; i++) step();
    assert.ok(Math.abs(s.camera.position.y - 0.22) < 1e-6);
    assert.ok(Math.abs(s.camera.position.y - getFirstPersonCameraHeight(true, s)) < 1e-6, 'feet do not move');
    input.onKeyUp({ code: 'KeyZ' }); for (let i = 0; i < 90; i++) step();
    assert.equal(s.crouching, false); assert.ok(Math.abs(s.camera.position.y - 0.3) < 1e-6);
    input.onKeyDown({ code: 'KeyZ' }); step(); input._releaseAllInputState(); step(); assert.equal(s.crouching, false);
    s.walkGrounded = false; input.onKeyDown({ code: 'KeyZ' }); step(); assert.equal(s.crouching, false);
    s.walkGrounded = true; s.walkMode = false; step(); assert.equal(s.crouching, false);
    s.walkMode = true; s.viewMode = 'flatland'; step(); assert.equal(s.crouching, false);
});

test('toggle is edge-triggered, custom bindings work, reload rebinding has one listener, and jumping clears crouch', t => {
    const { s, input, step } = harness(t);
    s.crouchToggle = true;
    for (let i = 0; i < 2; i++) { s._unbindWalkInput(); s._bindWalkInput(); }
    assert.equal(input.listeners.get('down').size, 1);
    input.rebindKey('KeyZ', 'KeyX');
    input.onKeyDown({ code: 'KeyX' }); input.onKeyUp({ code: 'KeyX' }); step(); assert.equal(s.crouching, true);
    input.onKeyDown({ code: 'KeyX', repeat: true }); step(); assert.equal(s.crouching, true);
    input.onKeyDown({ code: 'KeyX' }); step(); assert.equal(s.crouching, false);
    input.onKeyUp({ code: 'KeyX' }); input.onKeyDown({ code: 'KeyX' }); step();
    assert.equal(s._onWalkUpAction({ code: 'Space', timeStamp: 100 }), 'jump');
    assert.equal(s.crouching, false); assert.equal(s._crouchLatched, false);
});

test('real capsule shrinks at fixed feet; a low ceiling blocks standing and jumping until clear', t => {
    const { s, input, query, controllers, step } = harness(t, { physics: true });
    s._ensureWalkPhysicsController(s.thirdPersonPlayerPosition);
    input.onKeyDown({ code: 'KeyZ' }); step();
    let capsule = controllers.get('test-walk');
    assert.ok(Math.abs(capsule.position.y - capsule.halfHeight - capsule.radius) < 1e-8);
    assert.equal(2 * (capsule.halfHeight + capsule.radius), WALK_CROUCH_HEIGHT);
    const roof = Symbol('roof');
    query.registerProxy(roof, { id: 'roof', shape: { type: 'box', halfExtents: { x: 2, y: 0.1, z: 2 } }, position: { x: 0, y: 1.35, z: 0 } });
    input.onKeyUp({ code: 'KeyZ' }); step(); assert.equal(s.crouching, true);
    assert.equal(s._onWalkUpAction({ code: 'Space', timeStamp: 100 }), 'blocked');
    query.unregisterProxy(roof, 'roof'); step(); assert.equal(s.crouching, false);
    capsule = controllers.get('test-walk');
    assert.ok(Math.abs(2 * (capsule.halfHeight + capsule.radius) - 1.7) < 1e-8);
    assert.ok(Math.abs(capsule.position.y - capsule.halfHeight - capsule.radius) < 1e-8);
});

test('crouch motion reaches peers and changes to a crouching gait only while moving', () => {
    const scene = { walkMode: true, walkGrounded: true, crouching: true, velocity: { x: 0, z: 0 } };
    assert.equal(normalizeAvatarMotion(playerAvatarMotion(scene)), 'crouch');
    scene.velocity.x = 2; assert.equal(normalizeAvatarMotion(playerAvatarMotion(scene)), 'crouchWalk');
    scene.walkGrounded = false; assert.equal(playerAvatarMotion(scene), 'jump');
});
