// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { WorldInteractions } from '../src/modules/core/ui/WorldInteractions.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { parseModelAsset, disposeModelAsset, setModelAssetPose } from '../src/modules/core/assets/ModelAssetLoader.js';
import { listModelAttachmentTargets, modelAttachmentTargetMatrix, registerModelAttachmentSource, MODEL_ATTACHMENT_TARGET_LIMIT } from '../src/modules/core/assets/ModelAttachmentTargets.js';
import { createModelBoneAnchors, listModelBoneObjects, removeModelBoneAnchors } from '../src/modules/core/assets/ModelBoneAnchors.js';
import { createParentAttachmentComponentDefinition, resolveAttachmentWorldMatrix, attachmentPropertiesForWorldMatrix, ParentAttachmentComponentRuntime } from '../src/modules/core/components/builtins/ParentAttachmentComponent.js';
import { createEmptyHelperComponentDefinition, EmptyHelperComponentRuntime } from '../src/modules/core/components/builtins/EmptyHelperComponent.js';
import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
import { ComponentRuntimeManager } from '../src/modules/core/components/ComponentRuntimeManager.js';
import { FileEntity } from '../src/modules/core/files/entities/FileEntity.js';
import { GroupEntity } from '../src/modules/core/entities/default/GroupEntity.js';
import { intersectEntityPickupTarget } from '../src/modules/core/scene/index.js';
import { makeMinimalVRMBlob } from './helpers/vrm-fixture.mjs';

function object(id, properties = null) {
    return { id, type: 'core:group', position: new THREE.Vector3(), rotation: new THREE.Euler(), scale: new THREE.Vector3(1, 1, 1), mesh: new THREE.Group(),
        data: { components: properties ? [{ id: `attachment-${id}`, type: 'parent-attachment', version: 1, enabled: true,
            properties: { ...createParentAttachmentComponentDefinition().defaultProperties, ...properties } }] : [] } };
}
function assertMatrix(actual, expected) {
    actual.elements.forEach((value, i) => assert.ok(Math.abs(value - expected.elements[i]) < 1e-7, `matrix entry ${i}: ${value} versus ${expected.elements[i]}`));
}
function rig() {
    const host = object('model');
    host.mesh.position.set(3, 4, -2); host.position.copy(host.mesh.position);
    host.mesh.rotation.set(0.2, 0.6, -0.1); host.rotation.copy(host.mesh.rotation);
    host.mesh.scale.set(2, 1, 0.7); host.scale.copy(host.mesh.scale);
    const wrapper = new THREE.Group(); wrapper.position.set(0.5, -1, 0); wrapper.scale.setScalar(0.6);
    const model = new THREE.Group(); model.name = 'Rig';
    const hand = new THREE.Bone(); hand.name = 'Hand'; hand.position.set(0, 2, 0); hand.rotation.z = 0.5;
    model.add(hand); wrapper.add(model); host.mesh.add(wrapper);
    const unregister = registerModelAttachmentSource(host, model, model);
    const key = listModelAttachmentTargets(host)[0].value;
    return { host, model, hand, key, unregister };
}
function harness(host) {
    const objects = new Map([[host.id, host]]), activeIds = new Set([host.id]), calls = [];
    let allowed = true, layer = 0;
    const modules = new Map([
        ['core.entities', { api: { get: id => objects.get(id), getAll: () => [...objects.values()] } }],
        ['core.spaces', { api: { getActiveLayer: () => layer, getActiveEntityIds: () => activeIds } }],
        ['core.permissions', { api: { can: () => allowed } }],
        ['core.ui', { api: { async spawnBoneAnchorGraph(records, _modelId, _anchorIds, options) {
            return { spawned: records.length ? await modules.get('core.ui').api.spawnEntityGraphFromData(records, options.pose ? 'create joint controls' : 'create bone anchors', options) : [], reattachedCount: 0 };
        }, async spawnEntityGraphFromData(records, label, options) {
            calls.push({ records, label, options });
            assert.equal(options.isCurrent(), true);
            return records.map(record => {
                const entity = object(record.data.id); entity.data = structuredClone(record.data); objects.set(entity.id, entity); activeIds.add(entity.id); return entity;
            });
        } } }]
    ]);
    return { objects, modules, activeIds, calls, grid: { modules: { get: id => modules.get(id) } },
        set allowed(value) { allowed = value; }, set layer(value) { layer = value; } };
}

test('VRM humanoid names remain stable across independent loads and pose changes', async () => {
    const previous = globalThis.ProgressEvent;
    globalThis.ProgressEvent ||= class ProgressEvent { constructor(type, values = {}) { Object.assign(this, { type }, values); } };
    let model, replacement;
    try {
        model = await parseModelAsset(makeMinimalVRMBlob(), { name: 'avatar.vrm', mimeType: 'model/gltf-binary' });
        const host = object('vrm'); host.mesh.add(model);
        const clearOld = registerModelAttachmentSource(host, model, model);
        const targets = listModelAttachmentTargets(host);
        assert.equal(targets.filter(target => target.kind === 'humanoid').length, 15);
        assert.ok(targets.some(target => target.value === 'humanoid:leftHand'));
        const before = modelAttachmentTargetMatrix(host, 'humanoid:leftUpperArm').matrix.clone();
        setModelAssetPose(model, 'relaxed');
        const after = modelAttachmentTargetMatrix(host, 'humanoid:leftUpperArm').matrix;
        assert.notDeepEqual(after.elements, before.elements, 'follows the live raw bone pose');
        replacement = await parseModelAsset(makeMinimalVRMBlob(), { name: 'avatar.vrm', mimeType: 'model/gltf-binary' });
        host.mesh.add(replacement);
        const clearNew = registerModelAttachmentSource(host, replacement, replacement);
        assert.deepEqual(listModelAttachmentTargets(host), targets);
        assert.equal(clearOld(), false, 'old teardown cannot clear the replacement rig');
        assert.equal(clearNew(), true);
        assert.equal(modelAttachmentTargetMatrix(host, 'humanoid:leftHand').waiting, true);
    } finally { disposeModelAsset(model); disposeModelAsset(replacement); globalThis.ProgressEvent = previous; }
});

test('bone frames include fit wrappers and nonuniform ancestors, while edits preserve bone-local offsets', () => {
    const { host, hand, key } = rig();
    const child = object('anchor', { parentObjectId: host.id, parentBone: key, localX: 0.3 });
    const objects = new Map([[host.id, host], [child.id, child]]);
    const api = { get: id => objects.get(id) };
    hand.updateWorldMatrix(true, false);
    const expected = hand.matrixWorld.clone().multiply(new THREE.Matrix4().makeTranslation(0.3, 0, 0));
    assertMatrix(resolveAttachmentWorldMatrix(child, api).matrix, expected);
    const desired = hand.matrixWorld.clone().multiply(new THREE.Matrix4().makeTranslation(0.6, 0.2, -0.1));
    const converted = attachmentPropertiesForWorldMatrix(child, desired, api);
    assert.equal(converted.error, null);
    assert.equal(converted.properties.parentBone, key);
    assert.ok(Math.abs(converted.properties.localX - 0.6) < 1e-7);
    child.data.components[0].properties = converted.properties;
    assertMatrix(resolveAttachmentWorldMatrix(child, api).matrix, desired);
    hand.position.x += 1;
    hand.updateWorldMatrix(true, false);
    assertMatrix(resolveAttachmentWorldMatrix(child, api).matrix,
        hand.matrixWorld.clone().multiply(new THREE.Matrix4().makeTranslation(0.6, 0.2, -0.1)));
    const saved = JSON.stringify(child.data);
    assert.equal(saved.includes('matrixWorld'), false);
    assert.equal(saved.includes('node:'), true);
});

test('missing or unloaded bones keep the authored fallback and reject cross-layer resolution', () => {
    const host = object('parent');
    const child = object('child', { parentObjectId: host.id, parentBone: 'humanoid:head' });
    child.position.set(9, 8, 7);
    const api = { get: id => id === host.id ? host : child };
    const waiting = resolveAttachmentWorldMatrix(child, api);
    assert.equal(waiting.waiting, true);
    assert.deepEqual(new THREE.Vector3().setFromMatrixPosition(waiting.matrix).toArray(), [9, 8, 7]);
    registerModelAttachmentSource(host, host, new THREE.Group());
    assert.match(resolveAttachmentWorldMatrix(child, api).error, /unavailable/);
    assert.match(resolveAttachmentWorldMatrix(child, api, { activeIds: new Set([child.id]) }).error, /active layer/);
});

test('duplicate-named glTF bones have different keys and target enumeration is bounded', () => {
    const host = object('host'), model = new THREE.Group();
    for (let i = 0; i < 600; i++) { const bone = new THREE.Bone(); bone.name = 'Joint'; model.add(bone); }
    host.mesh.add(model); registerModelAttachmentSource(host, model, model);
    const targets = listModelAttachmentTargets(host);
    assert.equal(targets.length, MODEL_ATTACHMENT_TARGET_LIMIT);
    assert.equal(new Set(targets.map(target => target.value)).size, targets.length);
});

test('creating anchors is one exact-scale graph, leaves the rig intact, and skips existing bones', async () => {
    const { host, model } = rig(), h = harness(host);
    const sourceChildren = [...model.children];
    const result = await createModelBoneAnchors(h.grid, host.id);
    assert.deepEqual(result, { objectCount: 1, existingCount: 0 });
    assert.equal(h.calls.length, 1); assert.equal(h.calls[0].label, 'create bone anchors');
    assert.equal(h.calls[0].options.exactScale, true);
    const record = h.calls[0].records[0];
    assert.equal(record.type, 'core:group');
    assert.equal(record.data.components[0].properties.parentObjectId, host.id);
    assert.equal(record.data.components[1].type, 'empty-helper');
    assert.deepEqual(model.children, sourceChildren);
    assert.deepEqual(await createModelBoneAnchors(h.grid, host.id), { objectCount: 0, existingCount: 1 });
    assert.equal(h.calls.length, 1, 'repeating the action creates no duplicates');
});

test('creation checks permissions, source replacement, active layer and cancellation throughout placement', async () => {
    const { host, model } = rig(), h = harness(host);
    h.allowed = false;
    await assert.rejects(createModelBoneAnchors(h.grid, host.id), /permission/);
    h.allowed = true;
    h.activeIds.delete(host.id);
    await assert.rejects(createModelBoneAnchors(h.grid, host.id), /permission/);
    h.activeIds.add(host.id);
    const controller = new AbortController(); controller.abort();
    await assert.rejects(createModelBoneAnchors(h.grid, host.id, { signal: controller.signal }), /permission/);
    let finish;
    h.modules.get('core.ui').api.spawnEntityGraphFromData = async (_records, _label, options) => {
        assert.equal(options.isCurrent(), true);
        await new Promise(resolve => { finish = resolve; });
        assert.equal(options.isCurrent(), false);
        throw new Error('Placement was cancelled');
    };
    const pending = createModelBoneAnchors(h.grid, host.id);
    await assert.rejects(createModelBoneAnchors(h.grid, host.id), /already being created/);
    registerModelAttachmentSource(host, model, model);
    finish(); await assert.rejects(pending, /cancelled/);
    h.modules.get('core.ui').api.spawnEntityGraphFromData = async () => [];
    await createModelBoneAnchors(h.grid, host.id); // failure cleared the creation lock
});

test('bone anchors and descendants see the current final pose through the actual component scheduler', async () => {
    const { host, hand, key } = rig(), h = harness(host);
    const registry = new ComponentRegistry();
    registry.register(createParentAttachmentComponentDefinition());
    registry.register({ type: 'late-bone-animation', version: 1, targets: ['object'], defaultProperties: {}, propertySchema: {},
        createRuntime: () => ({ needsUpdate: true, updatePriority: 90, updateFrame() { hand.position.x += 1; } }) });
    host.data.components = [registry.create('late-bone-animation', {}, { id: 'bone-animation', targetKind: 'object' })];
    const anchor = object('anchor', { parentObjectId: host.id, parentBone: key });
    const prop = object('prop', { parentObjectId: anchor.id, localX: 0.25 });
    for (const entity of [anchor, prop]) { h.objects.set(entity.id, entity); h.activeIds.add(entity.id); }
    const manager = new ComponentRuntimeManager(h.grid, registry, { get: () => null }, { api: {} });
    for (const entity of [prop, anchor, host]) manager.attachObject(entity);
    for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));
    try {
        for (let i = 0; i < 3; i++) {
            manager.update(1 / 60);
            manager.runScheduledRenderFrame(() => {
                hand.updateWorldMatrix(true, false);
                anchor.mesh.updateWorldMatrix(true, false); prop.mesh.updateWorldMatrix(true, false);
                assertMatrix(anchor.mesh.matrixWorld, hand.matrixWorld);
                assertMatrix(prop.mesh.matrixWorld, hand.matrixWorld.clone().multiply(new THREE.Matrix4().makeTranslation(0.25, 0, 0)));
            });
        }
        assert.deepEqual(anchor.position.toArray(), [0, 0, 0], 'no per-frame authored transform writes');
    } finally { manager.destroy(); }
});

test('empty helper axes stay readable under scaled parents and release resources on update and teardown', () => {
    const host = object('empty'); host.mesh.scale.set(7, 2, 0.4); host.mesh.rotation.z = 0.3;
    let component = { id: 'helper', properties: { ...createEmptyHelperComponentDefinition().defaultProperties } };
    let focused = false;
    const runtime = new EmptyHelperComponentRuntime({ object: host, getComponent: () => component, isEditorFocused: () => focused });
    runtime.start();
    const axes = runtime.gizmos.current;
    let released = 0; axes.geometry.addEventListener('dispose', () => released++);
    axes.updateWorldMatrix(true, false);
    const size = new THREE.Vector3().setFromMatrixScale(axes.matrixWorld);
    assert.ok(size.distanceTo(new THREE.Vector3(1, 1, 1)) < 1e-7);
    assert.equal(axes.userData.componentGizmo, true); assert.equal(axes.raycast(), undefined);
    component.properties = { ...component.properties, showGizmo: false }; runtime.update();
    assert.equal(released, 1); assert.equal(host.mesh.children.length, 0);
    focused = true; runtime.setEditorFocused(); assert.ok(runtime.gizmos.current);
    runtime.destroy(); assert.equal(host.mesh.children.length, 0);
});

test('visible empty handles can be picked through model bounds and release priority with their runtime', async () => {
    const scene = new THREE.Scene();
    const host = Object.assign(Object.create(GroupEntity.prototype), object('hand'));
    await host.onCreate();
    const ancestor = new THREE.Group();
    ancestor.scale.set(2, 1, 0.5);
    ancestor.add(host.mesh);
    scene.add(ancestor);
    const modelBounds = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshBasicMaterial({ visible: false }));
    modelBounds.userData.entityId = 'model';
    scene.add(modelBounds);
    const raycaster = new THREE.Raycaster(new THREE.Vector3(0, 0, 5), new THREE.Vector3(0, 0, -1));
    const pick = () => {
        scene.updateMatrixWorld(true);
        return intersectEntityPickupTarget(raycaster, scene)?.object.userData.entityId;
    };
    const component = { id: 'helper', properties: { ...createEmptyHelperComponentDefinition().defaultProperties } };
    let focused = false;
    const context = { object: host, getComponent: () => component, isEditorFocused: () => focused };
    const runtime = new EmptyHelperComponentRuntime(context);
    assert.equal(pick(), 'model', 'the enclosing box is nearer than the hand proxy');
    runtime.start();
    assert.equal(pick(), 'hand', 'the visible handle wins even when the model uses fast bounds picking');

    component.properties.showGizmo = false;
    runtime.update();
    assert.equal(pick(), 'model', 'a hidden helper does not steal clicks');
    focused = true;
    runtime.setEditorFocused();
    assert.equal(pick(), 'hand', 'an editor-focused helper is visible and pickable');
    ancestor.visible = false;
    assert.equal(pick(), 'model', 'a hidden ancestor still excludes the handle');
    ancestor.visible = true;

    const replacement = new EmptyHelperComponentRuntime(context);
    replacement.start();
    runtime.destroy();
    assert.equal(pick(), 'hand', 'old teardown cannot clear the replacement handle');
    host.setPickable(false);
    replacement.updateFrame();
    assert.equal(pick(), 'model', 'explicit pickability opt-out is respected');
    host.setPickable(true);
    replacement.updateFrame();
    assert.equal(pick(), 'hand', 'a replacement proxy picks up the live helper');
    replacement.destroy();
    assert.equal(pick(), 'model', 'disable or unload restores ordinary picking');
    modelBounds.geometry.dispose();
    modelBounds.material.dispose();
});

test('legacy file preview disposal releases its bone attachment source', () => {
    const { host, model } = rig();
    const file = Object.assign(Object.create(FileEntity.prototype), host, { modelGroup: host.mesh,
        _attachmentSourceDispose: registerModelAttachmentSource(host, model, model), _disposeModelObject() {} });
    // The source is registered on the actual file entity, as the loading path does.
    file._attachmentSourceDispose = registerModelAttachmentSource(file, model, model);
    assert.equal(listModelAttachmentTargets(file).length, 1);
    file._dispose3DModelPreview();
    assert.equal(listModelAttachmentTargets(file).length, 0);
});


test('a Model component takes precedence over a file preview and restores it after removal', () => {
    const host = object('file'), preview = new THREE.Group(), component = new THREE.Group();
    const head = new THREE.Bone(); head.name = 'PreviewHead'; preview.add(head);
    const hand = new THREE.Bone(); hand.name = 'ComponentHand'; component.add(hand);
    host.mesh.add(preview, component);
    const removeComponent = registerModelAttachmentSource(host, component, component, { priority: 10 });
    const removePreview = registerModelAttachmentSource(host, preview, preview);
    assert.equal(listModelAttachmentTargets(host)[0].label, 'ComponentHand', 'a later preview load does not steal the active model source');
    removeComponent();
    assert.equal(listModelAttachmentTargets(host)[0].label, 'PreviewHead');
    removePreview();
    assert.deepEqual(listModelAttachmentTargets(host), []);
});


test('Model bone display reveals authored-hidden helpers, hides their picking, and leaves registered pose objects intact', async () => {
    const host = Object.assign(Object.create(GroupEntity.prototype), object('hand-control'));
    await host.onCreate();
    const attachment = { id: 'bone', type: 'parent-attachment', enabled: true,
        properties: { parentObjectId: 'model', boneModelObjectId: 'model', parentBone: 'humanoid:leftHand', boneMode: 'pose' } };
    const helper = { id: 'helper', type: 'empty-helper', enabled: true,
        properties: { ...createEmptyHelperComponentDefinition().defaultProperties, showGizmo: false } };
    host.data.components = [attachment, helper];
    let model = { id: 'model', data: { components: [{ type: 'model', enabled: true, properties: { boneDisplay: 'authored' } }] } };
    const entities = new Map([[host.id, host]]);
    const grid = { modules: { get: id => id === 'core.entities' ? { api: {
        get: id => id === model.id ? model : entities.get(id), getAll: () => [...entities.values(), model]
    } } : null } };
    let focused = false;
    const context = { object: host, grid, getComponent: () => helper, isEditorFocused: () => focused };
    const runtime = new EmptyHelperComponentRuntime(context);
    const authored = JSON.stringify(host.data.components);
    runtime.start(); assert.equal(runtime.gizmos.current, null);
    model.data.components[0].properties.boneDisplay = 'show'; runtime.updateFrame();
    assert.ok(runtime.gizmos.current); assert.ok(host.pickProxy.userData.emptyHelperPick);
    model.data.components[0].properties.boneDisplay = 'hide'; runtime.updateFrame();
    assert.equal(runtime.gizmos.current, null); assert.equal(host.pickProxy.visible, false);
    assert.equal(entities.get(host.id), host, 'hiding never removes the real bone object');
    assert.equal(JSON.stringify(host.data.components), authored, 'pose, binding and authored helper settings are unchanged');
    focused = true; runtime.setEditorFocused();
    assert.ok(runtime.gizmos.current); assert.equal(host.pickProxy.visible, true);
    focused = false; runtime.setEditorFocused(); assert.equal(host.pickProxy.visible, false);
    const replacement = new EmptyHelperComponentRuntime(context); replacement.start(); runtime.destroy();
    assert.equal(host.pickProxy.visible, false, 'old teardown cannot unhide the replacement');
    replacement.destroy();
    assert.equal(host.pickProxy.visible, true, 'the final owner restores the original pick visibility');
    assert.equal(host.pickProxy.userData.emptyHelperHidden, undefined);
    model = { id: 'model', data: { components: [{ type: 'model', enabled: true, properties: { boneDisplay: 'show' } }] } };
    const next = new EmptyHelperComponentRuntime(context); next.start();
    assert.ok(next.gizmos.current, 'replacement models are resolved live'); next.destroy(); host.grid = grid; host.onDestroy();
});


test('removal distinguishes generated anchors and controls, preserves props, and supports legacy helpers', async () => {
    const { host } = rig(), h = harness(host), removed = [];
    h.modules.get('core.ui').api.removeEntities = (ids, label) => {
        removed.push({ ids, label }); for (const id of ids) { h.objects.delete(id); h.activeIds.delete(id); } return true;
    };
    await createModelBoneAnchors(h.grid, host.id);
    await createModelBoneAnchors(h.grid, host.id, { pose: true });
    const original = listModelBoneObjects(h.grid, host.id);
    assert.equal(original.anchors.length, 1); assert.equal(original.controls.length, 1);
    assert.deepEqual(h.objects.get(original.anchors[0]).data.boneAnchorOrigin, { modelObjectId: host.id, kind: 'anchor', order: 1 });
    const prop = object('prop', { parentObjectId: host.id, parentBone: 'humanoid:head' }); prop.type = 'core:cube';
    const custom = object('custom', { parentObjectId: host.id, parentBone: 'humanoid:head' });
    custom.data.components.push({ type: 'empty-helper' }, { type: 'light' });
    for (const item of [prop, custom]) { h.objects.set(item.id, item); h.activeIds.add(item.id); }
    assert.deepEqual(removeModelBoneAnchors(h.grid, host.id), { objectCount: 1, remainingCount: 1 });
    assert.deepEqual(removed[0].ids, original.anchors);
    assert.equal(h.objects.has(original.controls[0]), true);
    assert.equal(h.objects.has(prop.id), true); assert.equal(h.objects.has(custom.id), true);
    assert.deepEqual(removeModelBoneAnchors(h.grid, host.id), { objectCount: 0, remainingCount: 1 });
    assert.equal(removed.length, 1);
    const legacy = object('legacy', { parentObjectId: host.id, parentBone: 'humanoid:head', boneMode: 'ik' });
    legacy.data.components[0].enabled = false;
    legacy.data.components.push({ type: 'empty-helper', properties: { showGizmo: true } });
    h.objects.set(legacy.id, legacy); h.activeIds.add(legacy.id);
    assert.deepEqual(removeModelBoneAnchors(h.grid, host.id, { pose: true }), { objectCount: 2, remainingCount: 0 });
    assert.equal(h.objects.has(legacy.id), false);
});

test('bone helper removal refuses cancellation and denied deletes before mutation', async () => {
    const { host } = rig(), h = harness(host);
    await createModelBoneAnchors(h.grid, host.id);
    const anchor = h.objects.get(listModelBoneObjects(h.grid, host.id).anchors[0]); anchor.data.owner = 'anchor-owner';
    let mutations = 0; h.modules.get('core.ui').api.removeEntities = () => { mutations++; return true; };
    const lifetime = new AbortController(); lifetime.abort();
    assert.throws(() => removeModelBoneAnchors(h.grid, host.id, { signal: lifetime.signal }), /permission/);
    assert.throws(() => removeModelBoneAnchors(h.grid, host.id, { isCurrent: () => false }), /permission/);
    h.modules.get('core.permissions').api.can = action => action !== 'entity:delete';
    assert.throws(() => removeModelBoneAnchors(h.grid, host.id), /permission/);
    h.modules.get('core.permissions').api.can = () => true;
    assert.equal(mutations, 0); assert.equal(h.objects.has(anchor.id), true);
    h.activeIds.delete(host.id); assert.throws(() => removeModelBoneAnchors(h.grid, host.id), /permission/);
});

test('bone removal restores stable helper ids, offsets and component records in one normal undo', async () => {
    const { host } = rig(), h = harness(host);
    await createModelBoneAnchors(h.grid, host.id, { pose: true });
    const ids = listModelBoneObjects(h.grid, host.id).controls, id = ids[0];
    h.objects.get(id).data.components[0].properties.localRotationX = 15;
    const saved = structuredClone(h.objects.get(id).data);
    const entities = h.modules.get('core.entities').api;
    entities.remove = id => { h.objects.delete(id); h.activeIds.delete(id); };
    entities.spawn = async (type, data) => { const entity = object(data.id); entity.type = type; entity.data = structuredClone(data); h.objects.set(entity.id, entity); h.activeIds.add(entity.id); return entity; };
    const ui = new WorldInteractions(h.grid);
    h.modules.get('core.ui').api.removeEntities = ui.removeEntities.bind(ui);
    assert.equal(removeModelBoneAnchors(h.grid, host.id, { pose: true }).objectCount, 1);
    assert.equal(ui.history.undoStack.length, 1); assert.equal(h.objects.has(id), false);
    assert.equal(await ui.history.undo(), true);
    assert.deepEqual(h.objects.get(id).data.components, saved.components);
    assert.deepEqual(h.objects.get(id).data.boneAnchorOrigin, saved.boneAnchorOrigin);
    assert.equal(await ui.history.redo(), true); assert.equal(h.objects.has(id), false);
});


function worldEditing(h, commit = () => true) {
    const entities = h.modules.get('core.entities').api;
    entities.getTypes = () => ['core:group', 'core:cube'];
    entities.remove = id => { h.objects.delete(id); h.activeIds.delete(id); };
    entities.spawn = async (type, data) => {
        const entity = object(data.id); entity.type = type; entity.data = structuredClone(data);
        for (const key of ['position', 'rotation', 'scale']) if (data[key]) Object.assign(entity[key], data[key]);
        h.objects.set(entity.id, entity); h.activeIds.add(entity.id); return entity;
    };
    h.modules.get('core.spaces').api.commitEntityTransform = commit;
    h.modules.set('core.components', { api: { reconcileObject() {}, attachObject() {} } });
    const ui = new WorldInteractions(h.grid);
    h.modules.get('core.ui').api.removeEntities = ui.removeEntities.bind(ui);
    h.modules.get('core.ui').api.spawnBoneAnchorGraph = ui.spawnBoneAnchorGraph.bind(ui);
    return ui;
}

for (const pose of [false, true]) test(`VRM helpers nest in the imported bone hierarchy without applying parent transforms twice (pose=${pose})`, async () => {
    const previous = globalThis.ProgressEvent;
    globalThis.ProgressEvent ||= class ProgressEvent { constructor(type, values = {}) { Object.assign(this, { type }, values); } };
    let model;
    try {
        model = await parseModelAsset(makeMinimalVRMBlob({ hierarchy: true }), { name: 'avatar.vrm', mimeType: 'model/gltf-binary' });
        const host = object('avatar-rig'); host.mesh.add(model); registerModelAttachmentSource(host, model, model);
        const h = harness(host), targets = listModelAttachmentTargets(host);
        await createModelBoneAnchors(h.grid, host.id, { pose });
        const helpers = new Map([...h.objects.values()].filter(o => o !== host)
            .map(o => [o.data.components[0].properties.parentBone, o]));
        assert.equal(helpers.size, 15);
        for (const target of targets) {
            const helper = helpers.get(target.value), binding = helper.data.components[0].properties;
            assert.equal(binding.parentObjectId, target.parentValue ? helpers.get(target.parentValue).id : host.id);
            assert.equal(binding.boneModelObjectId, host.id);
            assertMatrix(resolveAttachmentWorldMatrix(helper, h.modules.get('core.entities').api, { activeIds: h.activeIds }).matrix,
                modelAttachmentTargetMatrix(host, target.value).matrix);
        }
        assert.equal(helpers.get('humanoid:leftHand').data.components[0].properties.parentObjectId, helpers.get('humanoid:leftLowerArm').id);
        assert.equal(helpers.get('humanoid:leftFoot').data.components[0].properties.parentObjectId, helpers.get('humanoid:leftLowerLeg').id);
        assert.deepEqual(await createModelBoneAnchors(h.grid, host.id, { pose }), { objectCount: 0, existingCount: 15 });
    } finally { disposeModelAsset(model); globalThis.ProgressEvent = previous; }
});

test('removing anchors rebinds props to the same bone, preserves exact transforms and descendants, and undoes as one edit', async () => {
    const { host, hand, key } = rig(), h = harness(host);
    await createModelBoneAnchors(h.grid, host.id);
    const anchor = h.objects.get(listModelBoneObjects(h.grid, host.id).anchors[0]);
    Object.assign(anchor.data.components[0].properties, { localX: .7, localRotationZ: 25, localScaleX: 2 });
    const prop = object('watch', { parentObjectId: anchor.id, localX: .3, localRotationY: 31, localScaleY: .6 }); prop.type = 'core:cube';
    const child = object('watch-label', { parentObjectId: prop.id, localY: .1 });
    for (const item of [prop, child]) { h.objects.set(item.id, item); h.activeIds.add(item.id); }
    const entities = h.modules.get('core.entities').api, ui = worldEditing(h);
    const original = structuredClone(prop.data.components), descendant = structuredClone(child.data.components);
    const before = resolveAttachmentWorldMatrix(prop, entities).matrix.clone();
    const childBefore = resolveAttachmentWorldMatrix(child, entities).matrix.clone();
    hand.updateWorldMatrix(true, false);
    const relative = hand.matrixWorld.clone().invert().multiply(before);
    assert.deepEqual(removeModelBoneAnchors(h.grid, host.id), { objectCount: 1, remainingCount: 0 });
    assert.equal(h.objects.has(anchor.id), false); assert.equal(ui.history.undoStack.length, 1);
    const binding = prop.data.components[0].properties;
    assert.equal(binding.parentObjectId, host.id); assert.equal(binding.parentBone, key); assert.equal(binding.boneModelObjectId, host.id);
    assert.equal(prop.data.components[0].id, original[0].id);
    assert.ok(binding.localMatrix, 'rotated nonuniform helper scale preserves its exact local matrix');
    assertMatrix(resolveAttachmentWorldMatrix(prop, entities).matrix, before);
    assertMatrix(resolveAttachmentWorldMatrix(child, entities).matrix, childBefore);
    assert.deepEqual(child.data.components, descendant);
    hand.position.x += .5; hand.rotation.z += .3; hand.updateWorldMatrix(true, false);
    assertMatrix(resolveAttachmentWorldMatrix(prop, entities).matrix, hand.matrixWorld.clone().multiply(relative));
    const rebound = structuredClone(prop.data.components);
    assert.equal(await ui.history.undo(), true);
    assert.equal(h.objects.has(anchor.id), true); assert.deepEqual(prop.data.components, original);
    assert.equal(await ui.history.redo(), true);
    assert.equal(h.objects.has(anchor.id), false); assert.deepEqual(prop.data.components, rebound);
});

test('bone removal preserves disabled prop attachments and existing direct bone bindings', async () => {
    const { host, key } = rig(), h = harness(host);
    await createModelBoneAnchors(h.grid, host.id);
    const anchor = h.objects.get(listModelBoneObjects(h.grid, host.id).anchors[0]);
    const dormant = object('dormant', { parentObjectId: anchor.id, localX: .25 });
    dormant.data.components[0].enabled = false;
    const direct = object('direct', { parentObjectId: anchor.id, boneModelObjectId: host.id, parentBone: key, localRotationX: 23 });
    for (const item of [dormant, direct]) { h.objects.set(item.id, item); h.activeIds.add(item.id); }
    const oldDirect = structuredClone(direct.data.components[0].properties); worldEditing(h);
    removeModelBoneAnchors(h.grid, host.id);
    assert.equal(dormant.data.components[0].enabled, false);
    assert.equal(dormant.data.components[0].properties.parentBone, key);
    assert.ok(Math.abs(dormant.data.components[0].properties.localX - .25) < 1e-9);
    assert.deepEqual(direct.data.components[0].properties, { ...oldDirect, parentObjectId: host.id });
});

test('a denied child edit or failed attachment commit leaves every prop and helper intact', async () => {
    const { host } = rig(), h = harness(host);
    await createModelBoneAnchors(h.grid, host.id);
    const id = listModelBoneObjects(h.grid, host.id).anchors[0];
    const props = [object('first', { parentObjectId: id }), object('second', { parentObjectId: id })];
    for (const item of props) { item.data.owner = item.id; h.objects.set(item.id, item); h.activeIds.add(item.id); }
    const saved = props.map(item => structuredClone(item.data.components));
    let failOnce = false;
    const ui = worldEditing(h, target => { if (target === 'second' && failOnce) { failOnce = false; return false; } return true; });
    h.modules.get('core.permissions').api.can = (action, context) => !(action === 'entity:modify' && context.targetOwnerId === 'second');
    assert.throws(() => removeModelBoneAnchors(h.grid, host.id), /permission/);
    assert.equal(h.objects.has(id), true); assert.equal(ui.history.undoStack.length, 0);
    assert.deepEqual(props.map(item => item.data.components), saved);
    h.modules.get('core.permissions').api.can = () => true; failOnce = true;
    assert.throws(() => removeModelBoneAnchors(h.grid, host.id), /save/);
    assert.equal(h.objects.has(id), true); assert.equal(ui.history.undoStack.length, 0);
    assert.deepEqual(props.map(item => item.data.components), saved);
});

test('removal refuses an IK pole dependency and stale prop history instead of losing bindings', async () => {
    const { host } = rig(), h = harness(host);
    await createModelBoneAnchors(h.grid, host.id);
    const id = listModelBoneObjects(h.grid, host.id).anchors[0];
    const prop = object('prop', { parentObjectId: id, ikPoleObjectId: id });
    h.objects.set(prop.id, prop); h.activeIds.add(prop.id); const ui = worldEditing(h);
    assert.throws(() => removeModelBoneAnchors(h.grid, host.id), /IK pole/);
    assert.equal(h.objects.has(id), true);
    prop.data.components[0].properties.ikPoleObjectId = '';
    removeModelBoneAnchors(h.grid, host.id);
    prop.data.components[0].properties.localX += 1;
    assert.equal(await ui.history.undo(), false);
    assert.equal(h.objects.has(id), false); assert.equal(ui.history.undoStack.length, 1);
});


function addObject(h, entity) {
    h.objects.set(entity.id, entity); h.activeIds.add(entity.id); return entity;
}

for (const pose of [false, true]) test(`recreating helpers restores prop hierarchy, exact transforms and descendants in one undo step (pose=${pose})`, async () => {
    const { host, hand, key } = rig(), h = harness(host), ui = worldEditing(h);
    await createModelBoneAnchors(h.grid, host.id, { pose });
    const oldId = listModelBoneObjects(h.grid, host.id)[pose ? 'controls' : 'anchors'][0], oldAnchor = h.objects.get(oldId);
    Object.assign(oldAnchor.data.components[0].properties, { localX: .7, localRotationZ: 25, localScaleX: 2 });
    const prop = addObject(h, object('watch', { parentObjectId: oldId, localX: .3, localRotationY: 31, localScaleY: .6 })); prop.type = 'core:cube';
    const child = addObject(h, object('label', { parentObjectId: prop.id, localY: .1 }));
    const original = structuredClone(prop.data.components), descendant = structuredClone(child.data.components);
    const entities = h.modules.get('core.entities').api;
    const before = resolveAttachmentWorldMatrix(prop, entities).matrix.clone(), childBefore = resolveAttachmentWorldMatrix(child, entities).matrix.clone();
    removeModelBoneAnchors(h.grid, host.id, { pose });
    const direct = structuredClone(prop.data.components), historySize = ui.history.undoStack.length;
    const created = await createModelBoneAnchors(h.grid, host.id, { pose });
    const newId = listModelBoneObjects(h.grid, host.id)[pose ? 'controls' : 'anchors'][0];
    assert.notEqual(newId, oldId);
    assert.deepEqual(created, { objectCount: 1, existingCount: 0, reattachedCount: 1 });
    assert.equal(ui.history.undoStack.length, historySize + 1);
    assert.equal(ui.history.undoStack.at(-1).label, pose ? 'create joint controls' : 'create bone anchors');
    assert.equal(prop.data.components[0].id, original[0].id);
    assert.equal(prop.data.components[0].properties.parentObjectId, newId);
    assert.equal(prop.data.components[0].properties.parentBone, pose ? key : '');
    assert.equal(prop.data.components[0].properties.boneModelObjectId, pose ? host.id : '');
    assertMatrix(resolveAttachmentWorldMatrix(prop, entities).matrix, before);
    assertMatrix(resolveAttachmentWorldMatrix(child, entities).matrix, childBefore);
    assert.deepEqual(child.data.components, descendant);
    const recreated = structuredClone(prop.data.components);
    assert.equal(await ui.history.undo(), true);
    assert.equal(h.objects.has(newId), false); assert.deepEqual(prop.data.components, direct);
    assert.equal(await ui.history.undo(), true);
    assert.equal(h.objects.has(oldId), true); assert.deepEqual(prop.data.components, original);
    assert.equal(await ui.history.redo(), true); assert.equal(h.objects.has(oldId), false);
    assert.equal(await ui.history.redo(), true); assert.equal(h.objects.has(newId), true);
    assert.deepEqual(prop.data.components, recreated);
    hand.updateWorldMatrix(true, false);
    const relative = hand.matrixWorld.clone().invert().multiply(before);
    hand.position.x += .2; hand.rotation.z += .4; hand.updateWorldMatrix(true, false);
    assertMatrix(resolveAttachmentWorldMatrix(prop, entities).matrix, hand.matrixWorld.clone().multiply(relative));
});

for (const pose of [false, true]) test(`Create adopts direct props under existing transformed helpers without duplicates or drift (pose=${pose})`, async () => {
    const { host, key } = rig(), h = harness(host), ui = worldEditing(h);
    await createModelBoneAnchors(h.grid, host.id, { pose });
    const id = listModelBoneObjects(h.grid, host.id)[pose ? 'controls' : 'anchors'][0], anchor = h.objects.get(id);
    Object.assign(anchor.data.components[0].properties, { localX: .7, localRotationZ: 25, localScaleX: 2 });
    const prop = addObject(h, object('prop', { parentObjectId: host.id, parentBone: key, localX: .3, localRotationY: 31, localScaleY: .6 })); prop.type = 'core:cube';
    const entities = h.modules.get('core.entities').api, before = resolveAttachmentWorldMatrix(prop, entities).matrix.clone();
    const saved = structuredClone(prop.data.components), count = h.objects.size, historySize = ui.history.undoStack.length;
    assert.deepEqual(await createModelBoneAnchors(h.grid, host.id, { pose }), { objectCount: 0, existingCount: 1, reattachedCount: 1 });
    assert.equal(h.objects.size, count); assert.equal(ui.history.undoStack.length, historySize + 1);
    assert.equal(prop.data.components[0].properties.parentObjectId, id);
    if (pose) assert.deepEqual(prop.data.components[0].properties, { ...saved[0].properties, parentObjectId: id, boneModelObjectId: host.id });
    else assert.ok(prop.data.components[0].properties.localMatrix);
    assertMatrix(resolveAttachmentWorldMatrix(prop, entities).matrix, before);
    assert.deepEqual(await createModelBoneAnchors(h.grid, host.id, { pose }), { objectCount: 0, existingCount: 1 });
    assert.equal(ui.history.undoStack.length, historySize + 1, 'repeating Create adds no duplicate objects or history');
    assert.equal(await ui.history.undo(), true); assert.deepEqual(prop.data.components, saved); assert.equal(h.objects.has(id), true);
    assert.equal(await ui.history.redo(), true); assertMatrix(resolveAttachmentWorldMatrix(prop, entities).matrix, before);
});

for (const pose of [false, true]) test(`helper adoption matches stable bone keys, preserves disabled bindings and respects explicit parents and pose controls (pose=${pose})`, async () => {
    const { host, model, key } = rig();
    const secondBone = new THREE.Bone(); secondBone.name = 'Hand'; secondBone.position.set(.5, 1, 0); model.add(secondBone);
    registerModelAttachmentSource(host, model, model);
    const keys = listModelAttachmentTargets(host).map(target => target.value), h = harness(host); worldEditing(h);
    const props = keys.map((key, i) => { const prop = addObject(h, object(`prop-${i}`, { parentObjectId: host.id, parentBone: key, localX: .1 * (i + 1) })); prop.type = 'core:cube'; return prop; });
    props[1].data.components[0].enabled = false;
    const control = addObject(h, object('control', { parentObjectId: host.id, parentBone: key, boneMode: 'pose' }));
    const parent = addObject(h, object('authored-parent'));
    const nested = addObject(h, object('already-nested', { parentObjectId: parent.id, boneModelObjectId: host.id, parentBone: key }));
    const inactive = addObject(h, object('inactive-prop', { parentObjectId: host.id, parentBone: key })); h.activeIds.delete(inactive.id);
    const untouched = [control, nested, inactive].map(item => structuredClone(item.data));
    assert.equal((await createModelBoneAnchors(h.grid, host.id, { pose })).reattachedCount, 2);
    for (let i = 0; i < props.length; i++) {
        const anchor = h.objects.get(props[i].data.components[0].properties.parentObjectId);
        assert.equal(anchor.data.components[0].properties.parentBone, keys[i]);
        assert.ok(Math.abs(props[i].data.components[0].properties.localX - .1 * (i + 1)) < 1e-8);
    }
    assert.equal(props[1].data.components[0].enabled, false);
    assert.deepEqual([control, nested, inactive].map(item => item.data), untouched);
});

for (const pose of [false, true]) for (const existing of [false, true]) test(`denied edits and failed commits leave props and helpers unchanged (pose=${pose}, existing=${existing})`, async () => {
    const { host, key } = rig(), h = harness(host);
    let failOnce = false, spawnCount = 0;
    const ui = worldEditing(h, id => { if (id === 'second' && failOnce) { failOnce = false; return false; } return true; });
    if (existing) await createModelBoneAnchors(h.grid, host.id, { pose });
    const props = ['first', 'second'].map(id => { const prop = addObject(h, object(id, { parentObjectId: host.id, parentBone: key })); prop.type = 'core:cube'; prop.data.owner = id; return prop; });
    const saved = props.map(prop => structuredClone(prop.data)), anchors = listModelBoneObjects(h.grid, host.id)[pose ? 'controls' : 'anchors'], historySize = ui.history.undoStack.length;
    const entities = h.modules.get('core.entities').api, spawn = entities.spawn;
    entities.spawn = async (...args) => { spawnCount++; return spawn(...args); };
    h.modules.get('core.permissions').api.can = (action, context) => !(action === 'entity:modify' && context.targetOwnerId === 'second');
    await assert.rejects(createModelBoneAnchors(h.grid, host.id, { pose }), /permission/);
    assert.equal(spawnCount, 0, 'permissions are checked before creating any helpers');
    assert.deepEqual(props.map(prop => prop.data), saved); assert.deepEqual(listModelBoneObjects(h.grid, host.id)[pose ? 'controls' : 'anchors'], anchors);
    h.modules.get('core.permissions').api.can = () => true; failOnce = true;
    await assert.rejects(createModelBoneAnchors(h.grid, host.id, { pose }), /save/);
    assert.deepEqual(props.map(prop => prop.data), saved); assert.deepEqual(listModelBoneObjects(h.grid, host.id)[pose ? 'controls' : 'anchors'], anchors);
    assert.equal(ui.history.undoStack.length, historySize);
    assert.equal((await createModelBoneAnchors(h.grid, host.id, { pose })).reattachedCount, 2, 'failure releases the creation lock for retry');
});

for (const pose of [false, true]) test(`cancelled creation rolls back helpers before adopting props (pose=${pose})`, async () => {
    const { host, key } = rig(), h = harness(host), ui = worldEditing(h);
    const prop = addObject(h, object('prop', { parentObjectId: host.id, parentBone: key })); prop.type = 'core:cube';
    const saved = structuredClone(prop.data), lifetime = new AbortController(), entities = h.modules.get('core.entities').api, spawn = entities.spawn;
    entities.spawn = async (...args) => { const entity = await spawn(...args); lifetime.abort(); return entity; };
    await assert.rejects(createModelBoneAnchors(h.grid, host.id, { pose, signal: lifetime.signal }), /cancelled/);
    assert.deepEqual(prop.data, saved); assert.deepEqual(listModelBoneObjects(h.grid, host.id)[pose ? 'controls' : 'anchors'], []);
    assert.equal(ui.history.undoStack.length, 0);
});

for (const pose of [false, true]) test(`partial recreation reuses surviving helpers and undoes only missing helpers and prop parenting (pose=${pose})`, async () => {
    const { host, model, hand } = rig();
    const finger = new THREE.Bone(); finger.name = 'Finger'; finger.position.set(.2, 0, 0); hand.add(finger);
    registerModelAttachmentSource(host, model, model);
    const h = harness(host), ui = worldEditing(h), targets = listModelAttachmentTargets(host);
    await createModelBoneAnchors(h.grid, host.id, { pose });
    const byBone = () => new Map(listModelBoneObjects(h.grid, host.id)[pose ? 'controls' : 'anchors'].map(id => {
        const entity = h.objects.get(id); return [entity.data.components[0].properties.parentBone, entity];
    }));
    const original = byBone(), root = original.get(targets[0].value), oldLeaf = original.get(targets[1].value);
    ui.removeEntities([oldLeaf.id], 'remove one helper', { preserveBoneAttachments: true });
    const props = targets.map((target, i) => {
        const prop = addObject(h, object(`prop-${i}`, { parentObjectId: host.id, parentBone: target.value, localRotationY: 19 }));
        prop.type = 'core:cube'; return prop;
    });
    const historySize = ui.history.undoStack.length;
    assert.deepEqual(await createModelBoneAnchors(h.grid, host.id, { pose }), { objectCount: 1, existingCount: 1, reattachedCount: 2 });
    const recreated = byBone(), leaf = recreated.get(targets[1].value);
    assert.equal(recreated.get(targets[0].value).id, root.id);
    assert.equal(leaf.data.components[0].properties.parentObjectId, root.id);
    assert.equal(ui.history.undoStack.length, historySize + 1);
    assert.deepEqual(props.map(prop => prop.data.components[0].properties.parentObjectId), [root.id, leaf.id]);
    assert.equal(await ui.history.undo(), true);
    assert.equal(h.objects.has(root.id), true); assert.equal(h.objects.has(leaf.id), false);
    assert.ok(props.every(prop => prop.data.components[0].properties.parentObjectId === host.id));
    assert.equal(await ui.history.redo(), true);
    assert.equal(h.objects.has(root.id), true); assert.equal(h.objects.has(leaf.id), true);
    assert.deepEqual(props.map(prop => prop.data.components[0].properties.parentObjectId), [root.id, leaf.id]);
});


test('switching to disabled controls preserves bone-local shear, disabled props and all helper records', async () => {
    const { host, key } = rig(), h = harness(host), ui = worldEditing(h);
    await createModelBoneAnchors(h.grid, host.id);
    await createModelBoneAnchors(h.grid, host.id, { pose: true });
    const { anchors, controls } = listModelBoneObjects(h.grid, host.id);
    const control = h.objects.get(controls[0]);
    control.data.components[0].properties.boneMode = 'ik';
    control.data.components[0].enabled = false;
    const anchored = addObject(h, object('anchored', { parentObjectId: anchors[0], localX: .2 })); anchored.type = 'core:cube';
    const prop = addObject(h, object('disabled-prop', { parentObjectId: host.id, parentBone: key,
        localMatrix: [1, 0, 0, 0, .2, 1, 0, 0, 0, .3, 1, 0, .4, .5, .6, 1] })); prop.type = 'core:cube';
    prop.data.components[0].enabled = false;
    const original = structuredClone(prop.data.components[0]);
    const helpers = [...anchors, ...controls].map(id => structuredClone(h.objects.get(id).data));
    const anchoredData = structuredClone(anchored.data), entities = h.modules.get('core.entities').api;
    const anchoredBefore = resolveAttachmentWorldMatrix(anchored, entities).matrix.clone();
    const historySize = ui.history.undoStack.length;
    assert.deepEqual(await createModelBoneAnchors(h.grid, host.id, { pose: true }),
        { objectCount: 0, existingCount: 1, reattachedCount: 2 });
    assert.deepEqual(prop.data.components[0], { ...original, properties: { ...original.properties,
        parentObjectId: control.id, boneModelObjectId: host.id } });
    assert.deepEqual([...anchors, ...controls].map(id => h.objects.get(id).data), helpers);
    assert.equal(anchored.data.components[0].properties.parentObjectId, control.id);
    assert.equal(anchored.data.components[0].properties.parentBone, key);
    assertMatrix(resolveAttachmentWorldMatrix(anchored, entities).matrix, anchoredBefore);
    assert.equal(ui.history.undoStack.length, historySize + 1);
    assert.equal(await ui.history.undo(), true); assert.deepEqual(prop.data.components[0], original); assert.deepEqual(anchored.data, anchoredData);
    assert.equal(await ui.history.redo(), true); assert.equal(prop.data.components[0].enabled, false);
});


for (const sourcePose of [false, true]) for (const existing of [false, true])
test(`switching helper sets preserves props, descendants and one Undo without duplicates (sourcePose=${sourcePose}, existing=${existing})`, async () => {
    const { host, model, hand, key } = rig(), second = new THREE.Bone();
    second.name = 'Hand'; second.position.set(.5, 1, .2); model.add(second);
    registerModelAttachmentSource(host, model, model);
    const keys = listModelAttachmentTargets(host).map(t => t.value), h = harness(host), ui = worldEditing(h);
    const helpers = pose => listModelBoneObjects(h.grid, host.id)[pose ? 'controls' : 'anchors'].map(id => h.objects.get(id));
    await createModelBoneAnchors(h.grid, host.id, { pose: sourcePose });
    if (existing) await createModelBoneAnchors(h.grid, host.id, { pose: !sourcePose });
    const source = helpers(sourcePose);
    for (const helper of source) Object.assign(helper.data.components[0].properties,
        { localX: .7, localRotationZ: 25, localScaleX: 2 });
    if (existing) for (const helper of helpers(!sourcePose)) Object.assign(helper.data.components[0].properties,
        { localX: -.4, localRotationY: 17, localScaleY: .6 });
    const props = source.map((helper, i) => {
        const prop = addObject(h, object(`prop-${i}`, { parentObjectId: helper.id, localX: .3,
            localRotationY: 31, localScaleY: .6 })); prop.type = 'core:cube'; return prop;
    });
    props[1].data.components[0].enabled = false;
    const child = addObject(h, object('prop-child', { parentObjectId: props[0].id, localY: .1 }));
    const entities = h.modules.get('core.entities').api;
    const world = prop => resolveAttachmentWorldMatrix({ ...prop, data: {
        components: prop.data.components.map(c => ({ ...c, enabled: true })) } }, entities).matrix;
    const before = props.map(world), original = props.map(p => structuredClone(p.data.components));
    const childBefore = resolveAttachmentWorldMatrix(child, entities).matrix.clone(), childData = structuredClone(child.data);
    const sourceData = source.map(o => structuredClone(o.data)), historySize = ui.history.undoStack.length;
    assert.deepEqual(await createModelBoneAnchors(h.grid, host.id, { pose: !sourcePose }),
        { objectCount: existing ? 0 : 2, existingCount: existing ? 2 : 0, reattachedCount: 2 });
    const targets = helpers(!sourcePose), targetByBone = new Map(targets.map(o => [o.data.components[0].properties.parentBone, o]));
    const verify = () => {
        for (let i = 0; i < props.length; i++) {
            assertMatrix(world(props[i]), before[i]);
            assert.equal(props[i].data.components[0].id, original[i][0].id);
            assert.equal(props[i].data.components[0].enabled, original[i][0].enabled);
        }
        assertMatrix(resolveAttachmentWorldMatrix(child, entities).matrix, childBefore);
        assert.deepEqual(child.data, childData);
    };
    for (let i = 0; i < props.length; i++) assert.equal(props[i].data.components[0].properties.parentObjectId,
        targetByBone.get(keys[i]).id);
    assert.deepEqual(source.map(o => o.data), sourceData); verify();
    assert.equal(ui.history.undoStack.length, historySize + 1);
    assert.deepEqual(await createModelBoneAnchors(h.grid, host.id, { pose: !sourcePose }), { objectCount: 0, existingCount: 2 });
    assert.equal(ui.history.undoStack.length, historySize + 1, 'repeating the same Create is a no-op');
    assert.equal(await ui.history.undo(), true);
    assert.deepEqual(props.map(p => p.data.components), original); verify();
    assert.deepEqual(helpers(!sourcePose).map(o => o.id).sort(), existing ? targets.map(o => o.id).sort() : []);
    assert.equal(await ui.history.redo(), true); verify();
    for (const pose of [sourcePose, !sourcePose, sourcePose, !sourcePose]) {
        assert.deepEqual(await createModelBoneAnchors(h.grid, host.id, { pose }),
            { objectCount: 0, existingCount: 2, reattachedCount: 2 });
        assert.equal(helpers(pose).length, 2); verify();
    }
    hand.updateWorldMatrix(true, false);
    const relative = hand.matrixWorld.clone().invert().multiply(before[0]);
    hand.position.x += .2; hand.rotation.z += .4; hand.updateWorldMatrix(true, false);
    assertMatrix(world(props[0]), hand.matrixWorld.clone().multiply(relative));
});

for (const pose of [false, true]) test(`switching matches explicit bone keys and leaves authored subtrees, foreign rigs and helpers intact (pose=${pose})`, async () => {
    const { host, model, key } = rig(), second = new THREE.Bone(); second.name = 'Hand'; model.add(second);
    registerModelAttachmentSource(host, model, model);
    const keys = listModelAttachmentTargets(host).map(t => t.value), h = harness(host); worldEditing(h);
    await createModelBoneAnchors(h.grid, host.id, { pose: !pose });
    const sourceIds = listModelBoneObjects(h.grid, host.id)[pose ? 'anchors' : 'controls'];
    const prop = addObject(h, object('explicit-bone', { parentObjectId: sourceIds[0], boneModelObjectId: host.id,
        parentBone: keys[1], localX: .2 })); prop.type = 'core:cube';
    const authored = addObject(h, object('authored-parent', { parentObjectId: host.id, parentBone: key }));
    authored.data.components.push({ type: 'custom-component' });
    const nested = addObject(h, object('nested-prop', { parentObjectId: authored.id }));
    const foreign = addObject(h, object('foreign-binding', { parentObjectId: sourceIds[0], boneModelObjectId: 'another-model', parentBone: key }));
    const driver = addObject(h, object('driver', { parentObjectId: sourceIds[0], boneModelObjectId: host.id, parentBone: key, boneMode: 'pose' }));
    const inactive = addObject(h, object('inactive', { parentObjectId: sourceIds[0] })); h.activeIds.delete(inactive.id);
    const unrelated = addObject(h, object('unrelated-empty', { parentObjectId: host.id, parentBone: key }));
    unrelated.data.boneAnchorOrigin = { kind: 'authored-socket' }; unrelated.data.components.push({ type: 'empty-helper' });
    const socketProp = addObject(h, object('socket-prop', { parentObjectId: unrelated.id }));
    const untouched = [nested, foreign, driver, inactive, unrelated, socketProp], saved = untouched.map(o => structuredClone(o.data));
    await createModelBoneAnchors(h.grid, host.id, { pose });
    const helper = h.objects.get(prop.data.components[0].properties.parentObjectId);
    assert.equal(helper.data.components[0].properties.parentBone, keys[1]);
    assert.deepEqual(untouched.map(o => o.data), saved);
});

for (const pose of [false, true]) for (const existing of [false, true])
test(`switching permissions and save failures roll back the whole edit (pose=${pose}, existing=${existing})`, async () => {
    const { host } = rig(), h = harness(host);
    let failOnce = false, spawns = 0;
    const ui = worldEditing(h, id => { if (id === 'second' && failOnce) { failOnce = false; return false; } return true; });
    await createModelBoneAnchors(h.grid, host.id, { pose: !pose });
    if (existing) await createModelBoneAnchors(h.grid, host.id, { pose });
    const source = listModelBoneObjects(h.grid, host.id)[pose ? 'anchors' : 'controls'][0];
    const props = ['first', 'second'].map(id => { const prop = addObject(h, object(id, { parentObjectId: source, localX: .2 }));
        prop.type = 'core:cube'; prop.data.owner = id; return prop; });
    const saved = props.map(o => structuredClone(o.data)), helperIds = listModelBoneObjects(h.grid, host.id), historySize = ui.history.undoStack.length;
    const entities = h.modules.get('core.entities').api, spawn = entities.spawn;
    entities.spawn = async (...args) => { spawns++; return spawn(...args); };
    h.modules.get('core.permissions').api.can = (action, context) => !(action === 'entity:modify' && context.targetOwnerId === 'second');
    await assert.rejects(createModelBoneAnchors(h.grid, host.id, { pose }), /permission/);
    assert.equal(spawns, 0); assert.deepEqual(props.map(o => o.data), saved);
    h.modules.get('core.permissions').api.can = () => true; failOnce = true;
    await assert.rejects(createModelBoneAnchors(h.grid, host.id, { pose }), /save/);
    assert.deepEqual(props.map(o => o.data), saved); assert.deepEqual(listModelBoneObjects(h.grid, host.id), helperIds);
    assert.equal(ui.history.undoStack.length, historySize);
});

test('switch history refuses a changed source helper and succeeds after its binding is restored', async () => {
    const { host } = rig(), h = harness(host), ui = worldEditing(h);
    await createModelBoneAnchors(h.grid, host.id);
    const anchor = h.objects.get(listModelBoneObjects(h.grid, host.id).anchors[0]);
    const prop = addObject(h, object('prop', { parentObjectId: anchor.id, localRotationX: 14 })); prop.type = 'core:cube';
    const before = structuredClone(prop.data.components);
    await createModelBoneAnchors(h.grid, host.id, { pose: true });
    const after = structuredClone(prop.data.components), binding = structuredClone(anchor.data.components);
    anchor.data.components[0].properties.localX = 3;
    assert.equal(await ui.history.undo(), false); assert.deepEqual(prop.data.components, after);
    anchor.data.components = binding;
    assert.equal(await ui.history.undo(), true); assert.deepEqual(prop.data.components, before);
    assert.equal(await ui.history.redo(), true); assert.deepEqual(prop.data.components, after);
});


for (const pose of [false, true]) test(`partial switching reuses the surviving destination helper and restores it on Undo (pose=${pose})`, async () => {
    const { host, model, hand } = rig(), childBone = new THREE.Bone(); childBone.name = 'Finger'; hand.add(childBone);
    registerModelAttachmentSource(host, model, model);
    const h = harness(host), ui = worldEditing(h);
    await createModelBoneAnchors(h.grid, host.id, { pose: !pose });
    await createModelBoneAnchors(h.grid, host.id, { pose });
    const source = listModelBoneObjects(h.grid, host.id)[pose ? 'anchors' : 'controls'];
    const destination = listModelBoneObjects(h.grid, host.id)[pose ? 'controls' : 'anchors'];
    const survivor = destination[0];
    ui.removeEntities([destination[1]], 'remove one destination helper', { preserveBoneAttachments: true });
    const props = source.map((id, i) => { const prop = addObject(h, object(`prop-${i}`, { parentObjectId: id, localRotationY: 15 })); prop.type = 'core:cube'; return prop; });
    const before = props.map(o => structuredClone(o.data.components)), entities = h.modules.get('core.entities').api;
    const matrices = props.map(o => resolveAttachmentWorldMatrix(o, entities).matrix.clone());
    assert.deepEqual(await createModelBoneAnchors(h.grid, host.id, { pose }), { objectCount: 1, existingCount: 1, reattachedCount: 2 });
    assert.equal(props[0].data.components[0].properties.parentObjectId, survivor);
    assert.equal(h.objects.get(props[1].data.components[0].properties.parentObjectId).data.components[0].properties.parentObjectId, survivor);
    for (let i = 0; i < props.length; i++) assertMatrix(resolveAttachmentWorldMatrix(props[i], entities).matrix, matrices[i]);
    assert.equal(await ui.history.undo(), true); assert.deepEqual(props.map(o => o.data.components), before);
    assert.deepEqual(listModelBoneObjects(h.grid, host.id)[pose ? 'controls' : 'anchors'], [survivor]);
    assert.equal(await ui.history.redo(), true);
    for (let i = 0; i < props.length; i++) assertMatrix(resolveAttachmentWorldMatrix(props[i], entities).matrix, matrices[i]);
});

for (const pose of [false, true]) test(`cancelled switching leaves the source props and helper set intact (pose=${pose})`, async () => {
    const { host } = rig(), h = harness(host), ui = worldEditing(h);
    await createModelBoneAnchors(h.grid, host.id, { pose: !pose });
    const source = listModelBoneObjects(h.grid, host.id)[pose ? 'anchors' : 'controls'][0];
    const prop = addObject(h, object('prop', { parentObjectId: source, localX: .2 })); prop.type = 'core:cube';
    const before = structuredClone(prop.data), helpers = listModelBoneObjects(h.grid, host.id), size = ui.history.undoStack.length;
    const lifetime = new AbortController(), entities = h.modules.get('core.entities').api, spawn = entities.spawn;
    entities.spawn = async (...args) => { const created = await spawn(...args); lifetime.abort(); return created; };
    await assert.rejects(createModelBoneAnchors(h.grid, host.id, { pose, signal: lifetime.signal }), /cancelled/);
    assert.deepEqual(prop.data, before); assert.deepEqual(listModelBoneObjects(h.grid, host.id), helpers);
    assert.equal(ui.history.undoStack.length, size);
});


for (const pose of [false, true]) test(`switching moves an ordinary empty prop pivot with its attached assembly (pose=${pose})`, async () => {
    const { host } = rig(), h = harness(host); worldEditing(h);
    await createModelBoneAnchors(h.grid, host.id, { pose: !pose });
    const source = listModelBoneObjects(h.grid, host.id)[pose ? 'anchors' : 'controls'][0];
    const pivot = addObject(h, object('prop-pivot', { parentObjectId: source, localX: .2, localRotationY: 30 }));
    pivot.data.components.push({ type: 'empty-helper', properties: {} });
    const child = addObject(h, object('prop', { parentObjectId: pivot.id, localY: .3 })); child.type = 'core:cube';
    const entities = h.modules.get('core.entities').api, before = resolveAttachmentWorldMatrix(child, entities).matrix.clone();
    const childData = structuredClone(child.data);
    const result = await createModelBoneAnchors(h.grid, host.id, { pose });
    assert.equal(result.reattachedCount, 1);
    assert.equal(pivot.data.components[0].boneHelperRole, 'prop');
    const registry = new ComponentRegistry(); registry.register(createParentAttachmentComponentDefinition());
    const prepared = registry.prepare(structuredClone(pivot.data.components[0]), 'object');
    assert.deepEqual(prepared.errors, []); assert.equal(prepared.component.boneHelperRole, 'prop');
    pivot.data.components[0] = prepared.component;
    assert.equal(pivot.data.components[0].properties.parentObjectId, listModelBoneObjects(h.grid, host.id)[pose ? 'controls' : 'anchors'][0]);
    assert.deepEqual(child.data, childData); assertMatrix(resolveAttachmentWorldMatrix(child, entities).matrix, before);
    for (const destination of [!pose, pose, !pose, pose]) {
        assert.deepEqual(await createModelBoneAnchors(h.grid, host.id, { pose: destination }),
            { objectCount: 0, existingCount: 1, reattachedCount: 1 });
        assert.deepEqual(listModelBoneObjects(h.grid, host.id).anchors.length, 1);
        assert.deepEqual(listModelBoneObjects(h.grid, host.id).controls.length, 1);
        assert.deepEqual(child.data, childData); assertMatrix(resolveAttachmentWorldMatrix(child, entities).matrix, before);
    }
    assert.deepEqual(await createModelBoneAnchors(h.grid, host.id, { pose }), { objectCount: 0, existingCount: 1 });
    assert.equal(removeModelBoneAnchors(h.grid, host.id, { pose }).objectCount, 1);
    assert.equal(h.objects.has(pivot.id), true);
    assert.equal(pivot.data.components[0].properties.parentObjectId, host.id);
    assert.equal(pivot.data.components[0].boneHelperRole, 'prop');
    assert.deepEqual(await createModelBoneAnchors(h.grid, host.id, { pose }), { objectCount: 1, existingCount: 0, reattachedCount: 1 });
    assert.deepEqual(child.data, childData); assertMatrix(resolveAttachmentWorldMatrix(child, entities).matrix, before);
});

test('undoing helper creation snapshots active membership once for unrelated scene objects', async () => {
    const { host, key } = rig(), h = harness(host), ui = worldEditing(h);
    const prop = addObject(h, object('direct-prop', { parentObjectId: host.id, parentBone: key }));
    prop.type = 'core:cube';
    for (let i = 0; i < 200; i++) addObject(h, object(`unrelated-${i}`));
    await createModelBoneAnchors(h.grid, host.id);
    let scans = 0;
    const active = ui._activeEntityIds.bind(ui);
    ui._activeEntityIds = () => { scans++; return active(); };
    assert.equal(await ui.history.undo(), true);
    assert.equal(prop.data.components[0].properties.parentObjectId, host.id);
    assert.ok(scans < 12, `whole-scene membership must not be recopied for every unrelated object (got ${scans} scans)`);
});
