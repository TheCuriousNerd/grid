// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import aiDev from '../index.js';
import { Entity } from '../../../../src/modules/core/entities/Entity.js';
import { createCorePhysicsModule } from '../../../../src/modules/core/physics/index.js';
import { spaceToolIsReadOnly, GRID_SPACE_DYNAMIC_TOOLS } from '../server/CodexAppServerAdapter.js';

async function harness(t) {
    const modules = new Map(), timers = new Map(), saved = new Map();
    let owner = 'owner', layer = 0, canModify = true, present = true, commits = 0, inspections = 0;
    const grid = { modules: { get: id => modules.get(id), on() {}, emit() {} },
        storage: { set: (key, value) => saved.set(key, value) } };
    const entity = new Entity('bot', 'core:capsule', { owner, aiDevAgent: true, position: { x: 0, y: 3, z: 0 },
        scale: { x: 0.72, y: 0.72, z: 0.72 }, components: [] }, grid);
    entity.mesh = new THREE.Object3D(); entity.onUpdate(0);
    const camera = new THREE.PerspectiveCamera(); camera.position.set(9, 5, 8);
    modules.set('core.scene', { camera, renderer: { xr: { isPresenting: false } }, api: {} });
    modules.set('core.entities', { api: { get: id => present && id === entity.id ? entity : null } });
    modules.set('core.users', { api: { getCurrentUser: () => ({ publicKey: owner }) } });
    modules.set('core.spaces', { api: { getActiveEntityIds: () => new Set(present ? [entity.id] : []),
        getActiveLayer: () => layer, getContext: () => ({ owner, layer }), commitEntityTransform: () => { commits++; } } });
    modules.set('core.components', { api: { registerDefinition: () => () => {}, registerScheduledTask: () => () => {},
        getComponentRuntimeState: () => null, getComponentStatus: () => ({ state: 'ready' }) } });
    modules.set('core.ui', { api: {
        runWorldMutation: work => work(),
        inspectActiveWorld: () => { inspections++; return { entities: present ? [{ id: entity.id, canModify }] : [], total: present ? 1 : 0 }; },
        transformEntity(id, patch) {
            if (!canModify || !present || owner !== 'owner') return null;
            for (const key of ['position', 'rotation']) if (patch[key]) entity[key].set(patch[key].x, patch[key].y, patch[key].z);
            entity.onUpdate(0); return { id };
        }
    } });
    const physics = createCorePhysicsModule(); modules.set('core.physics', physics);
    await physics.onLoad({ ...grid, moduleId: 'core.physics' }, { use() {} });
    const dev = Object.assign({}, aiDev, { grid, ctx: { signal: new AbortController().signal,
        setTimeout: fn => { const id = Symbol(); timers.set(id, fn); return id; }, clearTimeout: id => timers.delete(id) },
        sessionOwnerKey: owner, embodimentOwner: owner, embodimentId: entity.id, spawnAvatar: true,
        avatarWalkMode: true, avatarControllerOwner: Symbol('test-avatar'), presentationControls: new Set(),
        views: new Set(), avatarLookPitch: 0, _ensureEmbodiment: async () => present ? entity : null,
        _setEmbodimentBusy() {}, _renderAll() {} });
    t.after(() => { dev._stopAvatarMotion('test ended'); physics.onUnload(); });
    const tick = frames => { for (let i = 0; i < frames; i++) dev.onUpdate(1 / 60); };
    const tool = (name, args = {}) => dev._executeSpaceTool(name, args);
    return { dev, entity, camera, modules, physics, tick, tool, timers, saved,
        commits: () => commits, inspections: () => inspections, owner: value => { owner = value; }, layer: value => { layer = value; },
        permission: value => { canModify = value; }, present: value => { present = value; } };
}

test('grounded avatars fall and stand at their capsule feet without moving the user camera', async t => {
    const h = await harness(t), camera = h.camera.matrix.clone();
    h.tick(180);
    const pose = h.dev._avatarPose();
    assert.equal(pose.grounded, true);
    assert.ok(Math.abs(h.entity.position.y - 0.478) < 0.02, `capsule feet: ${h.entity.position.y}`);
    assert.equal(pose.movementMode, 'walk');
    assert.ok(h.commits() > 0);
    assert.deepEqual(h.camera.position.toArray(), [9, 5, 8]);
    assert.deepEqual(h.camera.matrix, camera);
    const observed = await h.tool('grid_observe_space');
    assert.equal(observed.result.self.grounded, true);
    const inspections = h.inspections(), commits = h.commits();
    h.tick(120);
    assert.equal(h.inspections(), inspections, 'a stationary grounded avatar does not inspect the world every frame');
    assert.equal(h.commits(), commits, 'a stationary grounded avatar does not rewrite the space');
});

test('walks run over real controller frames, face the path, and report a blocked wall', async t => {
    const h = await harness(t); h.tick(120);
    let pending = h.tool('grid_move_self', { offset: { x: 1, y: 0, z: 0 } });
    await Promise.resolve(); h.tick(100);
    const arrived = (await pending).result;
    assert.equal(arrived.reached, true);
    assert.ok(Math.abs(h.entity.position.x - 1) < 0.04);
    assert.ok(Math.abs(h.entity.rotation.y - Math.PI / 2) < 1e-9);
    const token = Symbol('wall');
    h.physics.api.registerProxy(token, { id: 'wall', shape: { type: 'box', halfExtents: { x: 0.1, y: 2, z: 2 } }, position: { x: 2, y: 1, z: 0 } });
    pending = h.tool('grid_move_self', { offset: { x: 2, y: 0, z: 0 } });
    await Promise.resolve(); h.tick(180);
    const blocked = (await pending).result;
    assert.equal(blocked.reached, false);
    assert.equal(blocked.blocked, true);
    assert.ok(h.entity.position.x < 1.66, 'controller must stop before the wall');
    assert.equal(h.dev.avatarWalk, null);
    assert.equal(h.timers.size, 0);
});

test('look and avatar-relative movement share +Z facing, with pitch independent of the user camera', async t => {
    const h = await harness(t); h.tick(120);
    const view = await h.tool('grid_look_self', { yaw: Math.PI / 2, pitch: 0.25 });
    assert.equal(view.result.pitch, 0.25);
    const pending = h.tool('grid_move_self', { offset: { x: 0, y: 0, z: 1 }, relativeTo: 'avatar' });
    await Promise.resolve(); h.tick(100);
    assert.equal((await pending).result.reached, true);
    assert.ok(h.entity.position.x > 0.95);
    assert.ok(Math.abs(h.entity.position.z) < 1e-7);
    const eye = h.dev._avatarViewPose(h.entity).position;
    const looked = await h.tool('grid_look_self', { lookAt: { x: eye.x, y: eye.y + 1, z: eye.z + 1 } });
    assert.equal(looked.result.yaw, 0);
    assert.ok(Math.abs(looked.result.pitch - Math.PI / 4) < 1e-9);
    assert.deepEqual(h.camera.rotation.toArray(), [0, 0, 0, 'XYZ']);
    await assert.rejects(h.tool('grid_look_self', { yaw: 100 }), /radians/);
    await assert.rejects(h.tool('grid_look_self', { pitch: 0, lookAt: eye }), /Choose/);
    await assert.rejects(h.tool('grid_move_self', { offset: { x: 0, y: 1, z: 0 } }), /follows the ground/);
    await assert.rejects(h.tool('grid_move_self', { offset: { x: 40, y: 0, z: 0 } }), /too far/);
});

test('stand-on-ground is persistent and flying remains available', async t => {
    const h = await harness(t); h.tick(1);
    h.dev._setAvatarWalkMode(false);
    assert.equal(h.saved.get('avatarWalkMode'), false);
    assert.equal(h.physics.controllers.size, 0);
    const moved = await h.tool('grid_move_self', { offset: { x: 0, y: 2, z: 0 } });
    assert.equal(moved.result.movementMode, 'fly');
    const y = h.entity.position.y; h.tick(120);
    assert.equal(h.entity.position.y, y);
    h.dev._setAvatarWalkMode(true); h.tick(180);
    assert.equal(h.dev._avatarPose().grounded, true);
});

test('lookAt accounts for an off-centre head moving when the avatar turns', async t => {
    const h = await harness(t); h.tick(120);
    h.entity.rotation.y = Math.PI / 2;
    h.modules.get('core.components').api.getComponentRuntimeState = () => ({ eyeSource: 'humanoid-eyes', eyePosition: {
        x: h.entity.position.x - 0.6 * Math.cos(h.entity.rotation.y) + 0.1 * Math.sin(h.entity.rotation.y),
        y: h.entity.position.y + 0.3,
        z: h.entity.position.z + 0.6 * Math.sin(h.entity.rotation.y) + 0.1 * Math.cos(h.entity.rotation.y)
    } });
    const target = new THREE.Vector3(0, 1, 5);
    await h.tool('grid_look_self', { lookAt: { x: target.x, y: target.y, z: target.z } });
    const view = h.dev._avatarViewPose(h.entity);
    const actual = target.sub(new THREE.Vector3(view.position.x, view.position.y, view.position.z)).normalize();
    const expected = new THREE.Vector3(Math.sin(view.yaw) * Math.cos(view.pitch), Math.sin(view.pitch), Math.cos(view.yaw) * Math.cos(view.pitch));
    assert.ok(actual.distanceTo(expected) < 1e-7, 'the requested point is at the centre of the resulting POV');
});

test('world, profile, session and permission changes cancel active walks and release resources', async t => {
    for (const revoke of [h => h.layer(1), h => h.owner('other'), h => h.permission(false),
        h => h.present(false), h => { h.dev.sessionOwnerKey = null; }, h => { h.dev.disposed = true; }]) {
        const h = await harness(t); h.tick(120);
        const pending = h.tool('grid_move_self', { offset: { x: 4, y: 0, z: 0 } });
        await Promise.resolve();
        const rejected = assert.rejects(pending, /context|editable/);
        const before = h.entity.position.clone(); revoke(h); h.tick(1);
        await rejected;
        assert.deepEqual(h.entity.position, before);
        assert.equal(h.physics.controllers.size, 0);
        assert.equal(h.timers.size, 0);
    }
});

test('controller registry replacement is adopted and an externally edited pose is respected', async t => {
    const h = await harness(t); h.tick(120);
    const oldId = h.dev.avatarController.id;
    h.physics.api.removeController(h.dev.avatarControllerOwner, oldId);
    h.entity.position.set(3, 2, 1); h.tick(180);
    assert.equal(h.physics.controllers.size, 1);
    assert.ok(Math.abs(h.entity.position.x - 3) < 1e-8);
    assert.equal(h.dev._avatarPose().grounded, true);
    h.entity.position.set(-2, 2, -1); h.tick(180);
    assert.ok(Math.abs(h.entity.position.x + 2) < 1e-8);
});

test('changing between capsule and a taller avatar preserves grounded feet', async t => {
    const h = await harness(t); h.tick(120);
    const feet = h.entity.position.y - h.dev.avatarController.dimensions.half;
    h.entity.data.components.push({ id: 'ai-dev-avatar-bot', type: 'model', properties: { fitSize: 2.4 } });
    h.modules.get('core.components').api.getComponentRuntimeState = () => ({
        bounds: { min: { y: h.entity.position.y - 1 }, max: { y: h.entity.position.y + 1 } }
    });
    h.tick(120);
    assert.equal(h.dev._avatarPose().grounded, true);
    assert.ok(Math.abs(h.entity.position.y - 1 - feet) < 0.02);
    h.entity.data.components = []; h.tick(120);
    assert.ok(Math.abs(h.entity.position.y - 0.65 * 0.72 - feet) < 0.02);
    assert.equal(h.physics.controllers.size, 1);
});

test('avatar POV uses public eye state, excludes self, and does not spawn a missing avatar', async t => {
    const h = await harness(t);
    const scene = h.modules.get('core.scene'), calls = [];
    const eyePosition = { x: 0.1, y: 4, z: 0.2 };
    h.modules.get('core.components').api.getComponentRuntimeState = () => ({ eyePosition, eyeSource: 'humanoid-eyes' });
    scene.api.captureViewFrame = options => { calls.push(options); return { width: 960, height: 540,
        toDataURL: () => 'data:image/jpeg;base64,/9j/AA==' }; };
    const image = (await h.tool('grid_capture_avatar_pov')).result;
    assert.equal(image.viewpoint, 'avatar');
    assert.equal(image.eye.source, 'humanoid-eyes');
    assert.deepEqual(calls[0].position, eyePosition);
    assert.equal(calls[0].excludeEntityId, h.entity.id);
    assert.equal(image.scope, '3d-scene-only');
    assert.ok(image.excludes.includes('private window contents'));
    scene.renderer.xr.isPresenting = true;
    await assert.rejects(h.tool('grid_capture_avatar_pov'), /XR/);
    scene.renderer.xr.isPresenting = false;
    h.present(false);
    await assert.rejects(h.tool('grid_capture_avatar_pov'), /not present/);
    await assert.rejects(h.tool('grid_look_self', { yaw: 0 }), /not present/);
    assert.equal(calls.length, 1);
});

test('POV remains a read tool and new embodied tools have bounded schemas', () => {
    assert.equal(spaceToolIsReadOnly('grid_capture_avatar_pov'), true);
    assert.equal(spaceToolIsReadOnly('grid_look_self'), false);
    for (const name of ['grid_move_self', 'grid_look_self', 'grid_capture_avatar_pov']) {
        const tool = GRID_SPACE_DYNAMIC_TOOLS.find(tool => tool.name === name);
        assert.ok(tool); assert.equal(tool.inputSchema.additionalProperties, false);
    }
});
