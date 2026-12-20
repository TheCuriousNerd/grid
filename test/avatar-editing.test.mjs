// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { ACTIVE_AVATAR, avatarEntityId } from '../src/modules/core/presence/AvatarEditing.js';
import { AvatarEntity } from '../src/modules/core/presence/entities/AvatarEntity.js';
import { WorldInteractions } from '../src/modules/core/ui/WorldInteractions.js';
import { ObjectsMenu } from '../src/modules/core/ui/ObjectsMenu.js';
import { listSceneObjects } from '../src/modules/core/ui/SceneTargetOptions.js';
import { createModelBoneAnchors } from '../src/modules/core/assets/ModelBoneAnchors.js';
import { registerModelAttachmentSource, listModelAttachmentTargets } from '../src/modules/core/assets/ModelAttachmentTargets.js';
import { ModelBonePoseManager, assertBonePoseEditAllowed } from '../src/modules/core/assets/ModelBonePose.js';
import { resolveAttachmentWorldMatrix } from '../src/modules/core/components/builtins/ParentAttachmentComponent.js';
import Scene from '../src/modules/core/scene/index.js';

function object(id, owner = 'self', type = 'core:avatar') {
    const mesh = new THREE.Group();
    return { id, type, mesh, position: mesh.position, rotation: mesh.rotation, scale: mesh.scale,
        [ACTIVE_AVATAR]: type === 'core:avatar', data: { name: id, owner, publicKey: owner, localUser: owner === 'self', components: [] },
        setPresence(pose) { this.position.copy(pose.position); this.mesh.updateMatrixWorld(true); } };
}
function fixture() {
    const local = object(avatarEntityId('self')), remote = object(avatarEntityId('peer'), 'peer');
    const objects = new Map([[local.id, local], [remote.id, remote]]), active = new Set();
    let permission = true, user = 'self', teleportDisabled = false, position = { x: 0, y: 0, z: 0 };
    const modules = new Map([
        ['core.entities', { api: { get: id => objects.get(id), getAll: () => [...objects.values()] } }],
        ['core.users', { api: { getCurrentUser: () => ({ publicKey: user }) } }],
        ['core.permissions', { api: { can: () => permission, getLevel: () => 1 } }],
        ['core.spaces', { api: { getActiveLayer: () => 9, getActiveEntityIds: () => active, getEntityLayerId: () => 9,
            getContext: () => ({ type: 'visiting', owner: 'host' }),
            getSpaceComponents: () => teleportDisabled ? [{ type: 'space-users', properties: { disableTeleportation: true } }] : [] } }],
        ['core.scene', { api: { getPlayerPose: () => ({ position: { ...position }, rotation: { y: 0 } }),
            setPlayerPosition: value => { position = { ...value }; return true; } } }]
    ]);
    const grid = { modules: { get: id => modules.get(id), emit() {}, on() {}, off() {} } };
    return { grid, modules, local, remote, objects, active, get position() { return position; },
        set permission(value) { permission = value; }, set user(value) { user = value; }, set teleportDisabled(value) { teleportDisabled = value; } };
}

test('user inspection is independent of world/list visibility and never grants remote editing', async () => {
    const f = fixture(), ui = new WorldInteractions(f.grid);
    f.local.mesh.visible = false;
    const result = ui.inspectActiveWorld();
    assert.equal(result.entities.length, 2);
    assert.equal(result.entities.find(e => e.id === f.local.id).canModify, true);
    assert.equal(result.entities.find(e => e.id === f.remote.id).canModify, false);
    assert.ok(result.entities.every(e => !e.canDelete));
    assert.equal(ui.transformEntity(f.remote.id, { position: { x: 4 } }), null);
    assert.equal(ui.renameEntity(f.local.id, 'Wrong'), null);
    assert.equal(ui.setEntityPresentation(f.local.id, { color: '#ff0000' }), null);
    f.remote[ACTIVE_AVATAR] = false;
    assert.equal(ui.inspectActiveWorld().entities.length, 1);
    assert.deepEqual(listSceneObjects(f.grid).map(e => e.id), [f.local.id]);
    assert.equal(ObjectsMenu.prototype._canHostHierarchyChildren.call({}, f.local), true);
});

test('own XYZ edits move the player, preserve undo across avatar replacement, and recheck permissions', async () => {
    const f = fixture(), ui = new WorldInteractions(f.grid);
    assert.equal(ui.transformEntity(f.local.id, { position: { x: 3, y: 4, z: 5 } }).position.x, 3);
    assert.deepEqual(f.position, { x: 3, y: 4, z: 5 });
    const replacement = object(f.local.id); f.objects.set(replacement.id, replacement);
    await ui.history.undo(); assert.deepEqual(f.position, { x: 0, y: 0, z: 0 });
    await ui.history.redo(); assert.deepEqual(f.position, { x: 3, y: 4, z: 5 });
    assert.deepEqual(replacement.position.toArray(), [3, 4, 5]);
    f.permission = false;
    assert.equal(ui.inspectWorldHistory().undo.available, false);
    assert.equal(ui.transformEntity(replacement.id, { position: { z: 99 } }), null);
    f.permission = true; f.teleportDisabled = true;
    assert.equal(ui.transformEntity(replacement.id, { position: { z: 99 } }), null);
    f.teleportDisabled = false; f.user = 'other';
    assert.equal(ui.transformEntity(replacement.id, { position: { z: 99 } }), null);
    f.user = 'self';
    for (const patch of [{ rotation: { y: 1 } }, { scale: { x: 2 } }, { position: { x: NaN } }, { position: { x: 2e6 } }]) {
        assert.equal(ui.transformEntity(replacement.id, patch), null);
    }
});

test('children follow a live user root and stop resolving outside the active space', () => {
    const f = fixture(), child = object('child', 'self', 'core:group');
    child.data.components = [{ type: 'parent-attachment', properties: { parentObjectId: f.local.id, localX: 1 } }];
    f.local.position.set(4, 2, 3); f.local.rotation.y = Math.PI / 2;
    f.objects.set(child.id, child); f.active.add(child.id);
    const api = f.modules.get('core.entities').api;
    const resolved = resolveAttachmentWorldMatrix(child, api, { activeIds: f.active });
    assert.equal(resolved.error, null);
    const position = new THREE.Vector3().setFromMatrixPosition(resolved.matrix);
    assert.ok(position.distanceTo(new THREE.Vector3(4, 2, 2)) < 1e-7);
    assert.ok(resolveAttachmentWorldMatrix(child, api, { activeIds: f.active, allowAvatars: false }).error);
    f.local[ACTIVE_AVATAR] = false;
    assert.ok(resolveAttachmentWorldMatrix(child, api, { activeIds: f.active }).error);
});

test('avatar pose creation requires ownership and existing modify/spawn permissions', async () => {
    const f = fixture(), model = new THREE.Group(), bone = new THREE.Bone(); bone.name = 'Head'; model.add(bone); f.local.mesh.add(model);
    registerModelAttachmentSource(f.local, model, model);
    let graphs = 0;
    f.modules.set('core.ui', { api: { spawnBoneAnchorGraph: async (records, _modelId, _ids, guard) => { assert.equal(guard.isCurrent(), true); assert.equal(guard.pose, true); graphs++; return { spawned: records, reattachedCount: 0 }; } } });
    const result = await createModelBoneAnchors(f.grid, f.local.id, { pose: true });
    assert.equal(result.objectCount, 1); assert.equal(graphs, 1);
    f.permission = false;
    await assert.rejects(createModelBoneAnchors(f.grid, f.local.id, { pose: true }), /permission/);
    f.permission = true; f.user = 'peer';
    await assert.rejects(createModelBoneAnchors(f.grid, f.local.id, { pose: true }), /permission/);
    assert.equal(graphs, 1);
});

test('pose pass accepts the avatar owner and rejects foreign controls while preserving the animation base', () => {
    const f = fixture(), model = new THREE.Group(), bone = new THREE.Bone(); bone.name = 'Head'; model.add(bone); f.local.mesh.add(model);
    registerModelAttachmentSource(f.local, model, model);
    const key = listModelAttachmentTargets(f.local)[0].value;
    const child = object('control', 'self', 'core:group'); f.objects.set(child.id, child); f.active.add(child.id);
    child.data.components = [{ type: 'parent-attachment', properties: { parentObjectId: f.local.id, parentBone: key, boneMode: 'pose', localRotationZ: 45 } }];
    const context = { object: child, getComponent: () => child.data.components[0], host: { layerId: 9 } }, owner = {};
    const poses = new ModelBonePoseManager(f.grid); poses.register(owner, context);
    assert.doesNotThrow(() => assertBonePoseEditAllowed({ grid: f.grid, component: context.getComponent() }));
    poses.beginFrame(); poses.applyFrame(); assert.ok(bone.rotation.z > 0.7);
    poses.beginFrame(); assert.ok(Math.abs(bone.rotation.z) < 1e-7);
    child.data.owner = 'intruder'; poses.applyFrame(); assert.ok(Math.abs(bone.rotation.z) < 1e-7); assert.match(owner._bonePoseStatus, /owner/);
    f.user = 'peer'; assert.throws(() => assertBonePoseEditAllowed({ grid: f.grid, component: context.getComponent() }), /owner/);
    f.user = 'self'; f.permission = false; assert.throws(() => assertBonePoseEditAllowed({ grid: f.grid, component: context.getComponent() }), /permission/);
    poses.destroy();
});

test('player-position edits preserve the third-person offset and validate numeric bounds', () => {
    const scene = { camera: new THREE.PerspectiveCamera(), cameraMode: 'third', thirdPersonPlayerPosition: new THREE.Vector3(1, 2, 3),
        velocity: new THREE.Vector3(2, 3, 4), _syncThirdPersonCamera() { this.camera.position.copy(this.thirdPersonPlayerPosition).add(new THREE.Vector3(0, 1, 4)); } };
    assert.equal(Scene.api.setPlayerPosition.call(scene, { x: 9, y: 8, z: 7 }), true);
    assert.deepEqual(scene.thirdPersonPlayerPosition.toArray(), [9, 8, 7]);
    assert.deepEqual(scene.camera.position.toArray(), [9, 9, 11]); assert.deepEqual(scene.velocity.toArray(), [0, 0, 0]);
    assert.equal(Scene.api.setPlayerPosition.call(scene, { x: Infinity, y: 0, z: 0 }), false);
    assert.equal(Scene.api.setPlayerPosition.call(scene, { x: 2e6, y: 0, z: 0 }), false);
});


test('immediate avatar facing belongs to the attachment root exactly once', () => {
    const avatar = Object.create(AvatarEntity.prototype);
    Object.assign(avatar, { data: {}, rotation: new THREE.Euler(), mesh: new THREE.Group(),
        discGroup: new THREE.Group(), gazeRay: {}, setAwayState() {} });
    avatar.setPresence({ rotation: { y: Math.PI / 2 } }, { immediate: true });
    assert.equal(avatar.rotation.y, Math.PI / 2); assert.equal(avatar.mesh.rotation.y, Math.PI / 2);
    assert.equal(avatar.discGroup.rotation.y, 0);
});


test('player XYZ edits teleport the Walk Mode controller before its next authoritative step', () => {
    const controller = new THREE.Vector3(0, 0, 10);
    const scene = { camera: new THREE.PerspectiveCamera(), cameraMode: 'third', walkMode: true,
        thirdPersonPlayerPosition: controller.clone(), velocity: new THREE.Vector3(), walkColliders: new Map(),
        _resetWalkTapGesture() {}, _getMovementPosition() { return this.thirdPersonPlayerPosition; },
        _syncThirdPersonCamera() { this.camera.position.copy(this.thirdPersonPlayerPosition).add(new THREE.Vector3(0, 1, 4)); },
        _teleportWalkPhysicsController(position) { controller.copy(position); } };
    scene.api = { resetMovement: () => Scene.api.resetMovement.call(scene) };
    Scene.api.setPlayerPosition.call(scene, { x: 7, y: 3, z: 2 });
    scene.thirdPersonPlayerPosition.copy(controller);
    assert.deepEqual(scene.thirdPersonPlayerPosition.toArray(), [7, 3, 2]);
});
