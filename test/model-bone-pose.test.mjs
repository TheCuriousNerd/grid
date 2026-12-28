// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { ModelBonePoseManager, solveTwoBoneIK, assertBonePoseEditAllowed } from '../src/modules/core/assets/ModelBonePose.js';
import { listModelAttachmentTargets, getModelAttachmentTarget, registerModelAttachmentSource, isModelPoseManaged } from '../src/modules/core/assets/ModelAttachmentTargets.js';
import { parseModelAsset, disposeModelAsset } from '../src/modules/core/assets/ModelAssetLoader.js';
import { planBoneHelperAdoption } from '../src/modules/core/assets/ModelBoneRemoval.js';
import { createModelBoneAnchors } from '../src/modules/core/assets/ModelBoneAnchors.js';
import { createParentAttachmentComponentDefinition, attachmentPropertiesForWorldMatrix, resolveAttachmentWorldMatrix } from '../src/modules/core/components/builtins/ParentAttachmentComponent.js';
import { ModelComponentRuntime } from '../src/modules/core/components/builtins/ModelComponent.js';
import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
import { ComponentRuntimeManager } from '../src/modules/core/components/ComponentRuntimeManager.js';
import { WorldInteractions } from '../src/modules/core/ui/WorldInteractions.js';
import { makeMinimalVRMBlob } from './helpers/vrm-fixture.mjs';
import { AvatarTracking } from '../src/modules/core/presence/AvatarTracking.js';

const definition = createParentAttachmentComponentDefinition();

test('VRM animation, VMC tracking, manual FK and springs preserve their ordered ownership without accumulating offsets', async () => {
    globalThis.ProgressEvent ||= class {};
    const model = await parseModelAsset(makeMinimalVRMBlob({ hierarchy: true }), { name: 'pose.vrm' });
    const f = fixture(model), registration = f.register(f.control('rightUpperArm', { localRotationZ: 30 }));
    const runtime = model[Symbol.for('grid.modelAsset.runtime')];
    const arm = runtime.getHumanoidBones().find(b => b.name === 'rightUpperArm').node;
    const tracking = new AvatarTracking(new Map([['rightUpperArm', arm]]));
    const target = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0.3, 0.5));
    tracking.receive({ bones: [['rightUpperArm', target.toArray()]], expressions: [] });
    const mixer = new THREE.AnimationMixer(model);
    mixer.clipAction(model.animations.find(c => c.name === 'Grid Avatar / Walk')).play();
    const update = runtime.update; let ticks = 0;
    runtime.update = delta => { ticks++; return update.call(runtime, delta); };
    try {
        for (let frame = 0; frame < 12; frame++) {
            f.poses.beginFrame(); tracking.restore(); mixer.update(0.016); tracking.apply(0.016);
            const tracked = arm.quaternion.clone();
            assert.equal(isModelPoseManaged(model), true);
            f.poses.applyFrame({ realDelta: 0.016, timeScale: 1 });
            const expected = tracked.clone().multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, Math.PI / 6)));
            assert.ok(arm.quaternion.clone().normalize().angleTo(expected.normalize()) < 1e-6);
            assert.equal(ticks, frame + 1, 'springs advance once after the final manual pose');
        }
        registration.dispose(); tracking.restore();
    } finally { runtime.update = update; f.poses.destroy(); mixer.stopAllAction(); mixer.uncacheRoot(model); disposeModelAsset(model); }
});
function entity(id, properties = null) {
    return { id, type: 'core:group', position: new THREE.Vector3(), rotation: new THREE.Euler(), scale: new THREE.Vector3(1, 1, 1), mesh: new THREE.Group(),
        data: { owner: 'owner', components: properties ? [{ id: `attachment-${id}`, type: 'parent-attachment', version: 1, enabled: true,
            properties: { ...definition.defaultProperties, ...properties } }] : [] } };
}
function assertMatrix(actual, expected, tolerance = 1e-6) {
    actual.elements.forEach((value, i) => assert.ok(Math.abs(value - expected.elements[i]) < tolerance, `matrix entry ${i}: ${value} vs ${expected.elements[i]}`));
}
function fixture(model = null) {
    const source = entity('model'), root = new THREE.Bone(), middle = new THREE.Bone(), end = new THREE.Bone();
    root.name = 'UpperArm'; middle.name = 'Forearm'; end.name = 'Hand'; middle.position.x = 1; end.position.x = 1;
    root.add(middle); middle.add(end);
    model ||= new THREE.Group();
    if (!model.children.length) model.add(root);
    source.mesh.add(model);
    registerModelAttachmentSource(source, model, model);
    const objects = new Map([[source.id, source]]), active = new Set([source.id]);
    const modules = new Map();
    let allowed = true;
    const grid = { moduleId: 'core.assets', modules: { get: id => modules.get(id), emit() {}, on() {} } };
    modules.set('core.entities', { api: { get: id => objects.get(id), getAll: () => [...objects.values()] } });
    modules.set('core.spaces', { api: { getActiveLayer: () => 0, getEntityLayerId: () => 0, getActiveEntityIds: () => active } });
    modules.set('core.permissions', { api: { can: () => allowed, canUser: () => allowed } });
    const poses = new ModelBonePoseManager(grid);
    modules.set('core.assets', { api: { getBonePoseGeneration: () => poses.generation, registerBonePoseControl: (owner, context) => poses.register(owner, context) } });
    const add = (id, properties) => { const object = entity(id, properties); objects.set(id, object); active.add(id); return object; };
    const key = name => listModelAttachmentTargets(source).find(target => target.label === name)?.value;
    const control = (name, properties = {}, id = 'control') => add(id, { parentObjectId: source.id, parentBone: key(name), boneMode: 'pose', ...properties });
    const register = object => {
        const owner = {}, context = { object, getComponent: () => object.data.components[0], host: { layerId: 0 } };
        const dispose = poses.register(owner, context); return { owner, context, dispose };
    };
    return { source, model, root, middle, end, objects, active, modules, grid, poses, add, key, control, register,
        set allowed(value) { allowed = value; } };
}

test('FK controls apply additive offsets once, follow animation and restore the original joint on teardown', () => {
    const f = fixture(), control = f.control('UpperArm', { localRotationZ: 45 });
    const registration = f.register(control), animation = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.1, 0.2, 0.3));
    for (let frame = 0; frame < 20; frame++) {
        f.poses.beginFrame(); f.root.quaternion.copy(animation); f.poses.applyFrame();
        const expected = animation.clone().multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, Math.PI / 4)));
        assert.ok(f.root.quaternion.angleTo(expected) < 1e-7);
        f.root.updateWorldMatrix(true, false);
        assertMatrix(resolveAttachmentWorldMatrix(control, f.modules.get('core.entities').api).matrix, f.root.matrixWorld);
    }
    registration.dispose();
    assert.ok(f.root.quaternion.angleTo(animation) < 1e-7);
    f.poses.destroy();
});

test('pose blending weights rotations, translation and scale while attachment followers see the resulting joint', () => {
    const f = fixture(), control = f.control('UpperArm', { localRotationZ: 90, localX: 1, localScaleX: 2, poseWeight: 0.5 });
    const follower = f.add('prop', { parentObjectId: f.source.id, parentBone: f.key('Hand'), localZ: 0.1 });
    f.register(control); f.poses.beginFrame(); f.poses.applyFrame();
    assert.ok(Math.abs(f.root.rotation.z - Math.PI / 4) < 1e-7);
    assert.equal(f.root.position.x, 0.5); assert.equal(f.root.scale.x, 1.5);
    f.end.updateWorldMatrix(true, false);
    assertMatrix(resolveAttachmentWorldMatrix(follower, f.modules.get('core.entities').api).matrix,
        f.end.matrixWorld.clone().multiply(new THREE.Matrix4().makeTranslation(0, 0, 0.1)));
    f.poses.destroy();
});

test('editing and committing a posed joint uses its base frame and does not double the offset', () => {
    const f = fixture(), control = f.control('UpperArm', { localRotationZ: 45 }); f.register(control);
    f.poses.beginFrame(); f.poses.applyFrame();
    const desired = new THREE.Matrix4().makeRotationZ(Math.PI / 2);
    const converted = attachmentPropertiesForWorldMatrix(control, desired, f.modules.get('core.entities').api);
    assert.equal(converted.error, null); assert.ok(Math.abs(converted.properties.localRotationZ - 90) < 1e-7);
    control.data.components[0].properties = converted.properties;
    f.poses.beginFrame(); f.poses.applyFrame();
    assert.ok(Math.abs(f.root.rotation.z - Math.PI / 2) < 1e-7);
    assertMatrix(resolveAttachmentWorldMatrix(control, f.modules.get('core.entities').api).matrix, desired);
    f.poses.destroy();
});

test('a normal transform gesture previews the skeleton, cancels cleanly, commits once, and supports undo/redo', async () => {
    const f = fixture(), control = f.control('UpperArm');
    const history = [], commits = [];
    const world = Object.create(WorldInteractions.prototype); world.grid = f.grid;
    world._canLocally = () => true; world._syncPropertiesTransformFields = () => {};
    world._syncPreviewMesh = WorldInteractions.prototype._syncPreviewMesh;
    world._transformPreviews = new WeakMap(); world.history = { push: entry => history.push(entry) };
    f.modules.get('core.spaces').api.commitEntityTransform = id => { commits.push(id); };
    f.modules.set('core.components', { api: { reconcileObject() {} } });
    f.register(control);
    f.poses.beginFrame(); f.poses.applyFrame();
    const before = world._beginTransformEdit([control]);
    control.rotation.z = Math.PI / 3;
    f.poses.beginFrame(); f.poses.applyFrame();
    assert.ok(Math.abs(f.root.rotation.z - Math.PI / 3) < 1e-7, 'dragging previews the skeleton before persistence');
    world._cancelTransformEdit(before);
    f.poses.beginFrame(); f.poses.applyFrame();
    assert.ok(Math.abs(f.root.rotation.z) < 1e-7);
    const second = world._beginTransformEdit([control]); control.rotation.z = Math.PI / 4;
    f.poses.beginFrame(); f.poses.applyFrame();
    world._pushWorldUndo = entry => history.push(entry);
    const after = world._finishTransformEdit(second);
    world._recordTransformUndo('pose joint', second, after);
    assert.equal(history.length, 1);
    f.allowed = false;
    assert.throws(() => history[0].undo(), /permission/, 'history cannot bypass a revoked model permission');
    f.allowed = true;
    await history[0].undo(); f.poses.beginFrame(); f.poses.applyFrame();
    assert.ok(Math.abs(f.root.rotation.z) < 1e-7);
    await history[0].redo(); f.poses.beginFrame(); f.poses.applyFrame();
    assert.ok(Math.abs(f.root.rotation.z - Math.PI / 4) < 1e-7);
    assert.ok(Math.abs(control.data.components[0].properties.localRotationZ - 45) < 1e-7);
    assert.ok(after.length === 1);
    assert.equal(control._userTransformEdit, undefined);
    f.poses.destroy();
});

test('two-bone IK reaches its target under rotated and nonuniform model ancestors and preserves joint lengths', () => {
    const f = fixture();
    f.source.mesh.position.set(4, 2, -3); f.source.mesh.rotation.set(0.2, 0.6, 0.1); f.source.mesh.scale.set(2, 0.7, 1.4);
    f.source.mesh.updateWorldMatrix(true, true);
    const target = new THREE.Vector3(1, 1, 0.2).applyMatrix4(f.source.mesh.matrixWorld);
    const pole = new THREE.Vector3(0, 0, 2).applyMatrix4(f.source.mesh.matrixWorld);
    const result = solveTwoBoneIK(f.root, f.middle, f.end, target, pole);
    assert.equal(result.reachable, true); assert.ok(result.error < 1e-5, `IK error: ${result.error}`);
    assert.equal(f.middle.position.length(), 1); assert.equal(f.end.position.length(), 1);
});

test('IK targets clamp unreachable poses and handle a target at the chain origin without NaNs', () => {
    for (const target of [new THREE.Vector3(5, 1, 0), new THREE.Vector3()]) {
        const f = fixture(); const result = solveTwoBoneIK(f.root, f.middle, f.end, target, new THREE.Vector3(0, 0, 1));
        assert.equal(result.reachable, target.length() <= 2);
        assert.ok(f.root.quaternion.toArray().every(Number.isFinite));
        assert.ok(f.middle.quaternion.toArray().every(Number.isFinite));
        assert.ok(Number.isFinite(result.error));
    }
});

test('IK controls keep a stable target across frames, accept pole empties, and restore solved ancestors when removed', () => {
    const f = fixture(), target = f.control('Hand', { boneMode: 'ik', localX: -1, localY: 1, ikPoleObjectId: 'pole' });
    const pole = f.add('pole'); pole.mesh.position.z = 3;
    const registration = f.register(target);
    for (let i = 0; i < 10; i++) {
        f.poses.beginFrame(); f.poses.applyFrame();
        assert.equal(registration.owner._bonePoseStatus, null);
        assert.ok(f.end.getWorldPosition(new THREE.Vector3()).distanceTo(new THREE.Vector3(1, 1, 0)) < 1e-5);
        assertMatrix(resolveAttachmentWorldMatrix(target, f.modules.get('core.entities').api).matrix,
            new THREE.Matrix4().makeTranslation(1, 1, 0));
    }
    registration.dispose();
    assert.ok(f.root.quaternion.angleTo(new THREE.Quaternion()) < 1e-7);
    assert.ok(f.middle.quaternion.angleTo(new THREE.Quaternion()) < 1e-7);
    f.poses.destroy();
});

test('pose rig creation mirrors joint hierarchy, keeps the source model reference and remains distinct from follow anchors', async () => {
    const f = fixture(); const graphs = [];
    f.modules.set('core.ui', { api: { async spawnBoneAnchorGraph(records, _modelId, _ids, options) {
        return { spawned: await f.modules.get('core.ui').api.spawnEntityGraphFromData(records, options.pose ? 'create joint controls' : 'create bone anchors'), reattachedCount: 0 };
    }, async spawnEntityGraphFromData(records, label) {
        graphs.push({ records, label });
        return records.map(record => { const object = f.add(record.data.id); object.data = record.data; return object; });
    } } });
    const rig = await createModelBoneAnchors(f.grid, f.source.id, { pose: true });
    assert.equal(rig.objectCount, 3); assert.equal(graphs[0].label, 'create joint controls');
    const [upper, forearm, hand] = graphs[0].records.map(record => record.data);
    assert.equal(upper.components[0].properties.parentObjectId, f.source.id);
    assert.equal(forearm.components[0].properties.parentObjectId, upper.id);
    assert.equal(hand.components[0].properties.parentObjectId, forearm.id);
    assert.equal(hand.components[0].properties.boneModelObjectId, f.source.id);
    assert.equal(hand.components[0].properties.boneMode, 'pose');
    assert.equal((await createModelBoneAnchors(f.grid, f.source.id, { pose: true })).objectCount, 0);
    assert.equal((await createModelBoneAnchors(f.grid, f.source.id)).objectCount, 3, 'followers can coexist with pose controls');
});

test('pose edits require model permission, and a foreign control cannot drive a rig without authority', () => {
    const f = fixture(), control = f.control('UpperArm', { localRotationZ: 90 });
    f.allowed = false;
    assert.throws(() => assertBonePoseEditAllowed({ grid: f.grid, component: control.data.components[0] }), /permission/);
    control.data.owner = 'foreign'; const record = f.register(control);
    f.poses.beginFrame(); f.poses.applyFrame();
    assert.ok(f.root.quaternion.angleTo(new THREE.Quaternion()) < 1e-7);
    assert.match(record.owner._bonePoseStatus, /cannot edit/);
    f.poses.destroy();
});

test('the actual scheduler applies pose after animation and before following anchors render', async () => {
    const f = fixture(), registry = new ComponentRegistry(); registry.register(definition);
    registry.register({ type: 'animation-test', version: 1, targets: ['object'], defaultProperties: {}, propertySchema: {},
        createRuntime: () => ({ needsUpdate: true, updateFrame() { f.root.rotation.z = 0.2; } }) });
    f.source.data.components = [registry.create('animation-test', {}, { id: 'animation', targetKind: 'object' })];
    const control = f.control('UpperArm', { localRotationZ: 45 });
    const prop = f.add('prop', { parentObjectId: f.source.id, parentBone: f.key('Hand') });
    // This is about order, so time stands still: on a busy machine the real clock
    // charged the animation for time it never used, and the scheduler paused it.
    const manager = new ComponentRuntimeManager(f.grid, registry, { get: () => null }, { api: {} }, { scheduler: { now: () => 0 } });
    const api = { registerScheduledTask: options => manager.registerScheduledTask(options) };
    f.modules.set('core.components', { api, runtime: manager });
    const dispose = api.registerScheduledTask({ id: 'pose-test', owner: 'core.assets', phase: 'rig-pose', continuous: true, run: frame => f.poses.applyFrame(frame) });
    for (const object of [prop, control, f.source]) manager.attachObject(object);
    for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));
    try {
        for (let frame = 0; frame < 5; frame++) {
            f.poses.beginFrame(); manager.update(1 / 60);
            manager.runScheduledRenderFrame(() => {
                assert.ok(Math.abs(f.root.rotation.z - (0.2 + Math.PI / 4)) < 1e-7);
                f.end.updateWorldMatrix(true, false); prop.mesh.updateWorldMatrix(true, false);
                assertMatrix(prop.mesh.matrixWorld, f.end.matrixWorld);
            });
        }
    } finally { dispose(); manager.destroy(); f.poses.destroy(); }
});

test('a controlled real VRM advances its runtime once after posing and resumes normal ownership on cleanup', async () => {
    const previous = globalThis.ProgressEvent;
    globalThis.ProgressEvent ||= class ProgressEvent { constructor(type, data = {}) { Object.assign(this, { type }, data); } };
    let model;
    try {
        model = await parseModelAsset(makeMinimalVRMBlob({ hierarchy: true }), { name: 'avatar.vrm', mimeType: 'model/gltf-binary' });
        const f = fixture(model), control = f.control('leftUpperArm', { localRotationZ: 30 }); f.register(control);
        const bone = getModelAttachmentTarget(f.source, f.key('leftUpperArm')).node;
        const base = bone.quaternion.clone();
        const runtime = model[Symbol.for('grid.modelAsset.runtime')], original = runtime.update;
        const deltas = []; runtime.update = delta => { deltas.push(delta); return original(delta); };
        const renderer = Object.create(ModelComponentRuntime.prototype);
        Object.assign(renderer, { needsUpdate: true, root: { visible: true }, lease: { model } });
        f.poses.beginFrame(); assert.equal(isModelPoseManaged(model), true);
        renderer.updateFrame(1 / 60); f.poses.applyFrame({ realDelta: 1 / 60, timeScale: 1 });
        assert.deepEqual(deltas, [1 / 60]);
        assert.ok(bone.quaternion.angleTo(base.clone().multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 6))) < 1e-7, 'VRM runtime preserves the edited raw joint');
        f.poses.destroy(); assert.equal(isModelPoseManaged(model), false);
        renderer.updateFrame(1 / 60); assert.equal(deltas.length, 2);
    } finally { disposeModelAsset(model); globalThis.ProgressEvent = previous; }
});


test('staged controls are inert until promotion, and disable, mode changes and module replacement restore the rig', () => {
    const f = fixture(), control = f.control('UpperArm', { localRotationZ: 45 });
    const runtime = definition.createRuntime({ object: control, grid: f.grid, isStaging: true,
        getComponent: () => control.data.components[0], setStatus() {} });
    runtime.updateFrame(); f.poses.beginFrame(); f.poses.applyFrame();
    assert.equal(f.poses.controls.size, 0); assert.ok(Math.abs(f.root.rotation.z) < 1e-7);
    runtime.promote(); f.poses.beginFrame(); f.poses.applyFrame();
    assert.ok(Math.abs(f.root.rotation.z - Math.PI / 4) < 1e-7);
    f.poses.enabled = false; f.poses.beginFrame();
    assert.ok(Math.abs(f.root.rotation.z) < 1e-7); assert.equal(isModelPoseManaged(f.model), false);
    f.poses.enabled = true;
    const replacement = new ModelBonePoseManager(f.grid);
    f.modules.set('core.assets', { api: { getBonePoseGeneration: () => replacement.generation,
        registerBonePoseControl: (owner, context) => replacement.register(owner, context) } });
    runtime.updateFrame(); replacement.beginFrame(); replacement.applyFrame();
    assert.equal(f.poses.controls.size, 0); assert.equal(replacement.controls.size, 1);
    assert.ok(Math.abs(f.root.rotation.z - Math.PI / 4) < 1e-7);
    control.data.components[0].properties.boneMode = 'follow'; runtime.updateFrame();
    assert.ok(Math.abs(f.root.rotation.z) < 1e-7); assert.equal(replacement.controls.size, 0);
    runtime.destroy(); replacement.destroy(); f.poses.destroy();
});

test('duplicate drivers select one stable control, and zero blend leaves animation unchanged', () => {
    const f = fixture(), second = f.control('UpperArm', { localRotationZ: 90 }, 'b'), first = f.control('UpperArm', { localRotationZ: 30 }, 'a');
    const rejected = f.register(second); f.register(first);
    f.poses.beginFrame(); f.poses.applyFrame();
    assert.ok(Math.abs(f.root.rotation.z - Math.PI / 6) < 1e-7);
    assert.match(rejected.owner._bonePoseStatus, /Another control/);
    first.data.components[0].properties.poseWeight = 0;
    f.poses.beginFrame(); f.root.rotation.z = 0.3; f.poses.applyFrame();
    assert.ok(Math.abs(f.root.rotation.z - 0.3) < 1e-7);
    f.poses.destroy();
});

test('joint edits reject shear instead of saving a helper transform the skeleton cannot represent', () => {
    const f = fixture(), control = f.control('UpperArm');
    const shear = new THREE.Matrix4().set(1, 0.4, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
    const converted = attachmentPropertiesForWorldMatrix(control, shear, f.modules.get('core.entities').api);
    assert.match(converted.error, /shear/); assert.equal(converted.properties, null);
    f.poses.destroy();
});

function plantedLegFixture() {
    const model = new THREE.Group(), hips = new THREE.Bone(), legs = [];
    hips.name = 'Hips'; hips.position.y = 2; model.add(hips);
    for (const [side, x] of [['Left', 0.2], ['Right', -0.2]]) {
        const upper = new THREE.Bone(), knee = new THREE.Bone(), foot = new THREE.Bone();
        upper.name = `${side}Thigh`; knee.name = `${side}Knee`; foot.name = `${side}Foot`;
        upper.position.x = x; knee.position.y = -1; foot.position.y = -1;
        hips.add(upper); upper.add(knee); knee.add(foot); legs.push({ upper, knee, foot, x });
    }
    const f = fixture(model), hipControl = f.control('Hips', {}, 'hips-control');
    for (const [index, leg] of legs.entries()) {
        leg.control = f.control(leg.foot.name, { boneMode: 'ik', ikTargetSpace: 'model', localX: leg.x }, `foot-${index}`);
        leg.registration = f.register(leg.control);
    }
    f.register(hipControl);
    return { ...f, hips, hipControl, legs };
}

test('model-space foot IK stays planted while the hips crouch, rotates the knees, and survives serialization', () => {
    const f = plantedLegFixture(), hipProperties = f.hipControl.data.components[0].properties;
    try {
        for (let frame = 0; frame < 12; frame++) {
            hipProperties.localY = -0.05 * (frame + 1);
            hipProperties.localRotationY = frame;
            f.poses.beginFrame(); f.poses.applyFrame();
            for (const { foot, x, control, registration, knee, upper } of f.legs) {
                assert.equal(registration.owner._bonePoseStatus, null);
                const expected = new THREE.Vector3(x, 0, 0);
                assert.ok(foot.getWorldPosition(new THREE.Vector3()).distanceTo(expected) < 1e-5, 'hip movement must not move the foot');
                assert.ok(foot.getWorldQuaternion(new THREE.Quaternion()).angleTo(new THREE.Quaternion()) < 1e-6, 'the foot keeps its planted rotation');
                assertMatrix(resolveAttachmentWorldMatrix(control, f.modules.get('core.entities').api).matrix,
                    new THREE.Matrix4().makeTranslation(x, 0, 0));
                assert.equal(knee.position.length(), 1); assert.equal(foot.position.length(), 1);
                if (frame === 11) assert.ok(knee.getWorldPosition(new THREE.Vector3()).z > upper.getWorldPosition(new THREE.Vector3()).z + 0.2, 'the knee bends forward');
            }
        }
        const saved = JSON.parse(JSON.stringify(f.legs.map(leg => leg.control.data.components)));
        f.poses.destroy();
        const replacement = new ModelBonePoseManager(f.grid);
        replacement.register({}, { object: f.hipControl, getComponent: () => f.hipControl.data.components[0], host: { layerId: 0 } });
        for (const [index, leg] of f.legs.entries()) {
            leg.control.data.components = saved[index];
            replacement.register({}, { object: leg.control, getComponent: () => leg.control.data.components[0], host: { layerId: 0 } });
        }
        try {
            replacement.beginFrame(); replacement.applyFrame();
            for (const leg of f.legs) assert.ok(leg.foot.getWorldPosition(new THREE.Vector3()).distanceTo(new THREE.Vector3(leg.x, 0, 0)) < 1e-5);
        } finally { replacement.destroy(); }
        assert.equal(f.hips.position.y, 2);
        for (const leg of f.legs) assert.ok(leg.knee.quaternion.angleTo(new THREE.Quaternion()) < 1e-7);
    } finally { f.poses.destroy(); }
});

test('planted IK follows model transforms and uses the same model frame for preview and committed target edits', () => {
    const f = plantedLegFixture(), leg = f.legs[0], entities = f.modules.get('core.entities').api;
    f.hipControl.data.components[0].properties.localY = -0.6;
    try {
        for (const moved of [false, true]) {
            if (moved) {
                f.source.position.set(4, 2, -3); f.source.rotation.set(0.2, 0.6, 0.1); f.source.scale.set(2, 0.7, 1.4);
                f.source.mesh.position.copy(f.source.position); f.source.mesh.rotation.copy(f.source.rotation); f.source.mesh.scale.copy(f.source.scale);
            }
            f.source.mesh.updateWorldMatrix(true, true);
            f.poses.beginFrame(); f.poses.applyFrame();
            for (const current of f.legs) {
                const expected = new THREE.Matrix4().copy(f.source.mesh.matrixWorld).multiply(new THREE.Matrix4().makeTranslation(current.x, 0, 0));
                assertMatrix(resolveAttachmentWorldMatrix(current.control, entities).matrix, expected);
                assert.ok(current.foot.getWorldPosition(new THREE.Vector3()).distanceTo(new THREE.Vector3().setFromMatrixPosition(expected)) < 1e-5);
            }
        }
        const desired = f.source.mesh.matrixWorld.clone().multiply(new THREE.Matrix4().compose(
            new THREE.Vector3(leg.x, 0.2, 0.1), new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0.2, 0)), new THREE.Vector3(1, 1, 1)));
        const converted = attachmentPropertiesForWorldMatrix(leg.control, desired, entities);
        assert.equal(converted.error, null); assert.ok(Math.abs(converted.properties.localY - 0.2) < 1e-7);
        const previewRotation = new THREE.Quaternion();
        // Native gizmo previews are TRS, so use a uniform model for this rotation preview.
        f.source.scale.setScalar(1); f.source.mesh.scale.setScalar(1); f.source.mesh.updateWorldMatrix(true, true);
        const preview = f.source.mesh.matrixWorld.clone().multiply(new THREE.Matrix4().makeTranslation(leg.x, 0.2, 0.1));
        preview.decompose(leg.control.position, previewRotation, leg.control.scale);
        leg.control.rotation.setFromQuaternion(previewRotation); leg.control._suspendParentAttachment = true;
        f.poses.beginFrame(); f.poses.applyFrame();
        assert.ok(leg.foot.getWorldPosition(new THREE.Vector3()).distanceTo(leg.control.position) < 1e-5);
        delete leg.control._suspendParentAttachment;
        leg.control.data.components[0].properties = converted.properties;
        f.poses.beginFrame(); f.poses.applyFrame();
        assert.ok(leg.foot.getWorldPosition(new THREE.Vector3()).distanceTo(new THREE.Vector3().setFromMatrixPosition(preview)) < 1e-5);
    } finally { f.poses.destroy(); }
});

test('dragging hips previews a planted crouch, cancels, and commits one undoable pose', async () => {
    const f = plantedLegFixture(), history = [], world = Object.create(WorldInteractions.prototype);
    world.grid = f.grid; world._canLocally = () => true; world._syncPropertiesTransformFields = () => {};
    world._transformPreviews = new WeakMap(); world.history = { push: entry => history.push(entry) };
    world._pushWorldUndo = entry => history.push(entry);
    f.modules.get('core.spaces').api.commitEntityTransform = () => {};
    f.modules.set('core.components', { api: { reconcileObject() {} } });
    const check = lowered => {
        f.poses.beginFrame(); f.poses.applyFrame();
        assert.ok(Math.abs(f.hips.getWorldPosition(new THREE.Vector3()).y - (lowered ? 1.4 : 2)) < 1e-5);
        for (const leg of f.legs) assert.ok(leg.foot.getWorldPosition(new THREE.Vector3()).distanceTo(new THREE.Vector3(leg.x, 0, 0)) < 1e-5);
    };
    try {
        check(false);
        const cancelled = world._beginTransformEdit([f.hipControl]); f.hipControl.position.y -= 0.6;
        check(true); world._cancelTransformEdit(cancelled); check(false);
        const before = world._beginTransformEdit([f.hipControl]); f.hipControl.position.y -= 0.6;
        check(true); const after = world._finishTransformEdit(before);
        world._recordTransformUndo('crouch', before, after); check(true);
        assert.equal(history.length, 1);
        await history[0].undo(); check(false); await history[0].redo(); check(true);
    } finally { f.poses.destroy(); }
});


for (const boneMode of ['pose', 'ik']) test(`props restored under ${boneMode} controls follow the final animated bone rather than its gizmo frame`, () => {
    const f = fixture(), entities = f.modules.get('core.entities').api;
    f.source.position.set(3, 2, -1); f.source.mesh.position.copy(f.source.position);
    f.source.scale.set(2, 1, .7); f.source.mesh.scale.copy(f.source.scale);
    const control = f.control('Hand', { boneMode, poseWeight: .4, localX: 6, localY: 3,
        localRotationZ: 60, ...(boneMode === 'ik' ? { ikTargetSpace: 'model' } : {}) });
    control.data.components.push({ type: 'empty-helper', properties: {} });
    f.register(control);
    const prop = f.add('prop', { parentObjectId: f.source.id, parentBone: f.key('Hand'),
        localX: .3, localRotationY: 31, localScaleZ: .6 });
    prop.type = 'core:cube';
    const child = f.add('child', { parentObjectId: prop.id, localY: .2 });
    const original = structuredClone(prop.data.components[0]);
    try {
        f.poses.beginFrame(); f.root.rotation.z = .2; f.poses.applyFrame();
        const before = resolveAttachmentWorldMatrix(prop, entities).matrix.clone();
        const childBefore = resolveAttachmentWorldMatrix(child, entities).matrix.clone();
        const changes = planBoneHelperAdoption(entities, f.active, f.source.id, [control.id], { pose: true });
        assert.equal(changes.length, 1); prop.data.components[0] = changes[0].after;
        assert.deepEqual(prop.data.components[0], { ...original, properties: { ...original.properties,
            parentObjectId: control.id, boneModelObjectId: f.source.id } });
        assertMatrix(resolveAttachmentWorldMatrix(prop, entities).matrix, before);
        assertMatrix(resolveAttachmentWorldMatrix(child, entities).matrix, childBefore);
        f.end.updateWorldMatrix(true, false);
        const relative = f.end.matrixWorld.clone().invert().multiply(before);
        for (let frame = 0; frame < 8; frame++) {
            f.poses.beginFrame(); f.root.rotation.z = .1 * frame; f.poses.applyFrame();
            f.end.updateWorldMatrix(true, false);
            const expected = f.end.matrixWorld.clone().multiply(relative);
            assertMatrix(resolveAttachmentWorldMatrix(prop, entities).matrix, expected);
            assertMatrix(resolveAttachmentWorldMatrix(child, entities).matrix,
                expected.clone().multiply(new THREE.Matrix4().makeTranslation(0, .2, 0)));
            assert.notDeepEqual(resolveAttachmentWorldMatrix(control, entities).matrix.elements, f.end.matrixWorld.elements,
                'weighted FK and unreachable IK handles have different frames from the rendered bone');
        }
    } finally { f.poses.destroy(); }
});


for (const boneMode of ['pose', 'ik']) for (const startPose of [false, true])
test(`switching from ${startPose ? 'control' : 'anchor'} preserves a prop across animated ${boneMode} frames`, () => {
    const f = fixture(), entities = f.modules.get('core.entities').api;
    f.source.position.set(3, 2, -1); f.source.mesh.position.copy(f.source.position);
    f.source.scale.set(2, 1, .7); f.source.mesh.scale.copy(f.source.scale);
    const control = f.control('Hand', { boneMode, poseWeight: .4, localX: 6, localY: 3, localRotationZ: 60,
        ...(boneMode === 'ik' ? { ikTargetSpace: 'model' } : {}) });
    control.data.components.push({ type: 'empty-helper' }); f.register(control);
    const anchor = f.add('anchor', { parentObjectId: f.source.id, parentBone: f.key('Hand'), localX: .2, localRotationY: 15 });
    anchor.data.components.push({ type: 'empty-helper' });
    const prop = f.add('prop', { parentObjectId: startPose ? control.id : anchor.id, localX: .3, localRotationY: 31, localScaleZ: .6 }); prop.type = 'core:cube';
    const child = f.add('child', { parentObjectId: prop.id, localY: .2 });
    try {
        f.poses.beginFrame(); f.root.rotation.z = .2; f.poses.applyFrame();
        const initial = resolveAttachmentWorldMatrix(prop, entities).matrix.clone();
        f.end.updateWorldMatrix(true, false); const relative = f.end.matrixWorld.clone().invert().multiply(initial);
        for (const pose of [!startPose, startPose, !startPose]) {
            const before = resolveAttachmentWorldMatrix(prop, entities).matrix.clone();
            const changes = planBoneHelperAdoption(entities, f.active, f.source.id, [pose ? control.id : anchor.id], { pose });
            assert.equal(changes.length, 1); prop.data.components[0] = changes[0].after;
            assertMatrix(resolveAttachmentWorldMatrix(prop, entities).matrix, before);
            for (let frame = 0; frame < 4; frame++) {
                f.poses.beginFrame(); f.root.rotation.z = .1 * frame; f.poses.applyFrame();
                f.end.updateWorldMatrix(true, false); const expected = f.end.matrixWorld.clone().multiply(relative);
                assertMatrix(resolveAttachmentWorldMatrix(prop, entities).matrix, expected);
                assertMatrix(resolveAttachmentWorldMatrix(child, entities).matrix,
                    expected.clone().multiply(new THREE.Matrix4().makeTranslation(0, .2, 0)));
            }
        }
    } finally { f.poses.destroy(); }
});

test('an idle pose manager avoids whole-space visibility scans', () => {
    let scans = 0;
    const ids = Array.from({ length: 2000 }, (_, i) => `object-${i}`);
    const spaces = { api: { getVisibleEntityIds() { scans++; return new Set(ids); } } };
    const poses = new ModelBonePoseManager({ modules: { get: id => id === 'core.spaces' ? spaces : null } });
    for (let frame = 0; frame < 20; frame++) { poses.beginFrame(); poses.applyFrame(); }
    poses.destroy();
    assert.equal(scans, 0, 'scenes without pose controls must not copy their entity sets for rig work');
});
