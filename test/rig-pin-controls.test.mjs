// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { ModelBonePoseManager, assertBonePoseEditAllowed } from '../src/modules/core/assets/ModelBonePose.js';
import { registerModelAttachmentSource, getModelAttachmentTarget } from '../src/modules/core/assets/ModelAttachmentTargets.js';
import { parseModelAsset, disposeModelAsset } from '../src/modules/core/assets/ModelAssetLoader.js';
import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
import { ComponentTransactionCoordinator, componentRevision } from '../src/modules/core/components/ComponentTransaction.js';
import { createParentAttachmentComponentDefinition, resolveAttachmentWorldMatrix } from '../src/modules/core/components/builtins/ParentAttachmentComponent.js';
import { getRigPinStates, setRigIKPin, createRigPinControls } from '../src/modules/core/ui/RigPinControls.js';
import { editRigStartingPose, inspectRigStartingPose } from '../src/modules/core/ui/RigPoseControls.js';
import { UndoHistory } from '../src/modules/core/ui/UndoHistory.js';
import { makeMinimalVRMBlob } from './helpers/vrm-fixture.mjs';

async function fixture(t) {
    const previous = globalThis.ProgressEvent;
    globalThis.ProgressEvent ||= class ProgressEvent { constructor(type, values) { Object.assign(this, { type }, values); } };
    t.after(() => { globalThis.ProgressEvent = previous; });
    const model = await parseModelAsset(makeMinimalVRMBlob({ hierarchy: true }), { name: 'rig.vrm', mimeType: 'model/gltf-binary' });
    const definition = createParentAttachmentComponentDefinition(), registry = new ComponentRegistry(); registry.register(definition);
    const objects = new Map(), active = new Set(), modules = new Map(), events = new Map(), commits = [];
    let modelAllowed = true, targetAllowed = true, layer = 0;
    const grid = { modules: {
        get: id => modules.get(id),
        on(name, handler) { if (!events.has(name)) events.set(name, new Set()); events.get(name).add(handler); },
        off: (name, handler) => events.get(name)?.delete(handler),
        emit: (name, data) => { for (const handler of [...(events.get(name) || [])]) handler(data); }
    } };
    const add = (id, properties = null) => {
        const object = { id, type: 'core:group', position: new THREE.Vector3(), rotation: new THREE.Euler(), scale: new THREE.Vector3(1, 1, 1), mesh: new THREE.Group(),
            data: { owner: 'owner', components: properties ? [registry.create('parent-attachment', properties, { id: `attachment-${id}`, targetKind: 'object' })] : [] } };
        objects.set(id, object); active.add(id); return object;
    };
    const source = add('model'); source.mesh.add(model); registerModelAttachmentSource(source, model, model);
    modules.set('core.entities', { api: { get: id => objects.get(id) } });
    modules.set('core.spaces', { api: { getActiveLayer: () => layer, getEntityLayerId: () => 0, getActiveEntityIds: () => active, getContext: () => 'personal' } });
    modules.set('core.users', { api: { getCurrentUser: () => ({ publicKey: 'owner' }) } });
    modules.set('core.permissions', { api: { can: () => modelAllowed, canUser: () => modelAllowed } });
    const poses = new ModelBonePoseManager(grid), controls = [];
    for (const key of ['leftHand', 'rightHand', 'leftFoot', 'rightFoot', 'hips']) {
        const object = add(key, { parentObjectId: source.id, parentBone: `humanoid:${key}`, boneMode: key === 'hips' ? 'pose' : 'ik',
            localX: key === 'leftHand' ? -0.1 : key === 'rightHand' ? 0.1 : 0,
            localY: key.endsWith('Hand') ? 0.1 : 0 });
        poses.register({}, { object, getComponent: () => object.data.components[0], host: { layerId: 0 } }); controls.push(object);
    }
    const coordinator = new ComponentTransactionCoordinator({
        registry,
        resolve(target) {
            const object = objects.get(target.id);
            if (!targetAllowed || !object || !active.has(target.id)) return null;
            try { assertBonePoseEditAllowed({ grid, component: object.data.components[0] }); } catch { return null; }
            return { target, object, components: object.data.components };
        },
        apply(resolved, next) { resolved.object.data.components = structuredClone(next); },
        async reconcile() {},
        async commit(target) { commits.push(target.id); grid.modules.emit('component:changed', { target }); return true; }
    });
    const api = {
        getComponentRevision: target => componentRevision(objects.get(target.id).data.components),
        getComponentsWithRevision: target => ({ revision: api.getComponentRevision(target), components: structuredClone(objects.get(target.id).data.components) }),
        applyComponentTransaction: (...args) => coordinator.execute(...args),
        async restoreComponentsSnapshot(target, snapshot, options) { await coordinator.execute(target, [{ op: 'replace', components: snapshot }], options); return true; }
    };
    modules.set('core.components', { api });
    const world = { grid, history: new UndoHistory(grid), _canLocally: () => targetAllowed,
        _pushWorldUndo(entry) { this.history.push(entry); } };
    const frame = () => { poses.beginFrame(); poses.applyFrame(); };
    const bone = key => getModelAttachmentTarget(source, `humanoid:${key}`).node;
    const position = key => bone(key).getWorldPosition(new THREE.Vector3());
    frame();
    t.after(async () => { await coordinator.destroy(); poses.destroy(); disposeModelAsset(model); });
    return { world, grid, modules, objects, active, poses, controls, source, events, commits, coordinator, frame, bone, position, add,
        set modelAllowed(value) { modelAllowed = value; }, set targetAllowed(value) { targetAllowed = value; }, set layer(value) { layer = value; } };
}

function matrixNear(actual, expected) {
    actual.elements.forEach((value, index) => assert.ok(Math.abs(value - expected.elements[index]) < 1e-6, `matrix entry ${index}`));
}

test('all four limbs pin and unpin without changing target or skeletal pose, with one transaction and history entry each', async t => {
    const f = await fixture(t), entities = f.modules.get('core.entities').api;
    for (const key of ['leftHand', 'rightHand', 'leftFoot', 'rightFoot']) {
        const object = f.objects.get(key), initial = resolveAttachmentWorldMatrix(object, entities).matrix;
        const tip = f.position(key), rotation = f.bone(key).getWorldQuaternion(new THREE.Quaternion());
        for (const pinned of [true, false]) {
            const count = f.commits.length, history = f.world.history.undoStack.length;
            assert.equal(await setRigIKPin(f.world, key, pinned), true); f.frame();
            assert.equal(f.commits.length, count + 1); assert.equal(f.world.history.undoStack.length, history + 1);
            matrixNear(resolveAttachmentWorldMatrix(object, entities).matrix, initial);
            assert.ok(f.position(key).distanceTo(tip) < 1e-5);
            assert.ok(f.bone(key).getWorldQuaternion(new THREE.Quaternion()).angleTo(rotation) < 1e-6);
            assert.equal(getRigPinStates(f.grid, 'model').find(state => state.key === key).pinned, pinned);
        }
        await f.world.history.undo(); f.frame();
        assert.equal(getRigPinStates(f.grid, 'model').find(state => state.key === key).pinned, true);
        await f.world.history.redo(); f.frame();
        assert.equal(getRigPinStates(f.grid, 'model').find(state => state.key === key).pinned, false);
    }
    const count = f.commits.length;
    assert.equal(await setRigIKPin(f.world, 'leftHand', false), false);
    assert.equal(f.commits.length, count, 'an unchanged pin does not add a commit');
});

test('a mixed pin selection keeps one foot fixed while the other follows hips, and repinning preserves the new stance', async t => {
    const f = await fixture(t), left = f.position('leftFoot'), right = f.position('rightFoot');
    await setRigIKPin(f.world, 'rightFoot', true);
    f.objects.get('hips').data.components[0].properties.localY = -0.1; f.frame();
    assert.ok(f.position('rightFoot').distanceTo(right) < 1e-5);
    assert.ok(Math.abs(f.position('leftFoot').y - left.y + 0.1) < 1e-5);
    const replanted = f.position('leftFoot');
    await setRigIKPin(f.world, 'leftFoot', true); f.frame();
    assert.ok(f.position('leftFoot').distanceTo(replanted) < 1e-5);
    f.objects.get('hips').data.components[0].properties.localY = -0.2; f.frame();
    assert.ok(f.position('leftFoot').distanceTo(replanted) < 1e-5);
    assert.ok(f.position('rightFoot').distanceTo(right) < 1e-5);
    await setRigIKPin(f.world, 'rightFoot', false); f.frame();
    assert.ok(f.position('rightFoot').distanceTo(right) < 1e-5, 'unpinning while crouched must not move the foot');
    f.objects.get('hips').data.components[0].properties.localY = -0.25; f.frame();
    assert.ok(Math.abs(f.position('rightFoot').y - right.y + 0.05) < 1e-5);
    assert.ok(f.position('leftFoot').distanceTo(replanted) < 1e-5);
});

test('pin edits and history enforce permissions, revisions and world boundaries and resolve replacement component APIs live', async t => {
    const f = await fixture(t);
    f.modelAllowed = false; await assert.rejects(setRigIKPin(f.world, 'leftFoot', true), /permission/);
    f.modelAllowed = true; f.targetAllowed = false; await assert.rejects(setRigIKPin(f.world, 'leftFoot', true), /editable/);
    f.targetAllowed = true;
    const object = f.objects.get('leftFoot'); object._suspendParentAttachment = true;
    await assert.rejects(setRigIKPin(f.world, 'leftFoot', true), /Finish/); delete object._suspendParentAttachment;
    assert.equal(f.world.history.undoStack.length, 0);
    await setRigIKPin(f.world, 'leftFoot', true);
    const current = f.modules.get('core.components').api; let replacementCalls = 0;
    f.modules.set('core.components', { api: { ...current, async restoreComponentsSnapshot(...args) { replacementCalls++; return current.restoreComponentsSnapshot(...args); } } });
    await f.world.history.undo(); assert.equal(replacementCalls, 1);
    await f.world.history.redo();
    const entry = f.world.history.undoStack.at(-1);
    f.layer = 1; await assert.rejects(entry.undo(), /original space/); f.layer = 0;
    f.modelAllowed = false; await assert.rejects(entry.undo(), /permission|read-only/i); f.modelAllowed = true;
    object.data.components[0].properties.localZ += 0.02;
    await assert.rejects(entry.undo(), /conflict/i);
});

test('closing pin controls aborts an in-flight transaction before it can change the pose or history', async t => {
    const f = await fixture(t), controller = new AbortController();
    let prepared, release;
    const started = new Promise(resolve => { prepared = resolve; });
    const wait = new Promise(resolve => { release = resolve; });
    f.coordinator.preflight = async () => { prepared(); await wait; };
    const before = JSON.stringify(f.objects.get('leftFoot').data.components);
    const pending = setRigIKPin(f.world, 'leftFoot', true, { signal: controller.signal });
    await started; controller.abort(); release();
    await assert.rejects(pending, /abort|cancel/i);
    assert.equal(JSON.stringify(f.objects.get('leftFoot').data.components), before);
    assert.equal(f.world.history.undoStack.length, 0); assert.equal(f.commits.length, 0);
});

test('quick pin buttons expose their state, follow undo and external changes, and release every listener on close', async t => {
    const f = await fixture(t), previousDocument = globalThis.document;
    class Element {
        constructor() { this.children = []; this.style = {}; this.attributes = {}; this.listeners = new Map(); }
        appendChild(child) { this.children.push(child); child.parent = this; }
        setAttribute(key, value) { this.attributes[key] = value; }
        addEventListener(name, handler) { this.listeners.set(name, handler); }
        async click() { await this.listeners.get('click')?.({ stopPropagation() {} }); }
        remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
    }
    globalThis.document = { createElement: () => new Element() };
    t.after(() => { globalThis.document = previousDocument; });
    const controls = new THREE.EventDispatcher(); controls.enabled = true; controls.dragging = false;
    const ui = createRigPinControls(f.world, 'model', controls), buttons = ui.el.children.slice(1, 5);
    assert.equal(buttons.length, 4); assert.equal(buttons[0].attributes['aria-label'], 'Pin left hand');
    await buttons[0].click(); f.frame();
    assert.equal(buttons[0].attributes['aria-label'], 'Unpin left hand'); assert.equal(buttons[0].attributes['aria-pressed'], 'true');
    assert.equal(controls.enabled, true);
    await f.world.history.undo(); f.frame();
    assert.equal(buttons[0].attributes['aria-pressed'], 'false');
    assert.ok(buttons.every(button => !button.disabled), 'undo must not leave the pin buttons disabled');
    controls.dragging = true; controls.dispatchEvent({ type: 'dragging-changed' }); assert.ok(buttons.every(button => button.disabled));
    controls.dragging = false; controls.dispatchEvent({ type: 'dragging-changed' });
    assert.equal(ui.el.children[1], buttons[0], 'state updates retain the focused button node');
    const reset = ui.el.children.find(child => child.textContent === 'Reset Pose');
    const setStart = ui.el.children.find(child => child.textContent === 'Set Start');
    assert.equal(reset.disabled, true); assert.equal(setStart.disabled, false);
    await setStart.click(); assert.equal(reset.disabled, false);
    f.objects.get('hips').data.components[0].properties.localY = -0.15;
    f.frame(); await reset.click(); f.frame();
    assert.equal(f.objects.get('hips').data.components[0].properties.localY, 0);
    await f.world.history.undo();
    assert.equal(f.objects.get('hips').data.components[0].properties.localY, -0.15);
    assert.equal(reset.disabled, false);
    ui.destroy(); ui.destroy();
    assert.ok([...f.events.values()].every(handlers => handlers.size === 0));
    const count = f.commits.length; await buttons[0].click(); assert.equal(f.commits.length, count);
});

async function resetFixture(t) {
    const f = await fixture(t);
    const head = f.add('head', { parentObjectId: 'model', parentBone: 'humanoid:head', boneMode: 'pose' });
    f.poses.register({}, { object: head, getComponent: () => head.data.components[0], host: { layerId: 0 } });
    const pole = f.add('knee-pole', { parentObjectId: 'model', localZ: 1 });
    pole.mesh.position.z = 1;
    f.objects.get('rightFoot').data.components[0].properties.ikPoleObjectId = pole.id;
    await setRigIKPin(f.world, 'leftFoot', true); await setRigIKPin(f.world, 'rightFoot', true); f.frame();
    await editRigStartingPose(f.world, 'model', { save: true });
    const snapshot = () => [...f.objects.values()].map(object => [object.id, structuredClone(object.data.components).map(component => {
        if (component.type === 'parent-attachment') component.properties.localMatrix ??= null;
        return component;
    })]);
    const before = snapshot(), bones = ['hips', 'head', 'leftHand', 'rightHand', 'leftFoot', 'rightFoot'].map(key => [key, f.position(key)]);
    f.objects.get('hips').data.components[0].properties.localY = -0.15;
    f.objects.get('head').data.components[0].properties.localRotationX = 25;
    f.objects.get('rightFoot').data.components[0].properties.localX += 0.05;
    pole.data.components[0].properties.localZ = 2;
    await setRigIKPin(f.world, 'leftFoot', false); f.frame();
    return Object.assign(f, { snapshot, before, edited: snapshot(), bones });
}

test('reset restores FK, IK, poles and pins as one undoable action and preserves the saved baseline', async t => {
    const f = await resetFixture(t), history = f.world.history.undoStack.length;
    assert.equal(inspectRigStartingPose(f.world, 'model').canReset, true);
    assert.equal(await editRigStartingPose(f.world, 'model'), true); f.frame();
    assert.equal(f.world.history.undoStack.length, history + 1);
    assert.deepEqual(f.snapshot(), f.before);
    for (const [key, position] of f.bones) assert.ok(f.position(key).distanceTo(position) < 1e-5, `${key} returns to its starting pose`);
    const saved = f.objects.get('hips').data.components[0].properties.rigStartingPose;
    assert.equal(saved.entries.length, 7);
    assert.ok(saved.entries.every(entry => !('rigStartingPose' in entry.pose)), 'the snapshot never recursively stores itself');
    assert.ok(saved.entries.every(entry => Object.keys(entry).sort().join(',') === 'bone,kind,pose'), 'portable snapshots use bone keys, not object IDs');
    assert.equal(await editRigStartingPose(f.world, 'model'), false);
    assert.equal(f.world.history.undoStack.length, history + 1, 'an unchanged reset does not add history');
    await f.world.history.undo(); f.frame(); assert.deepEqual(f.snapshot(), f.edited);
    const previous = f.modules.get('core.components').api; let liveCalls = 0;
    f.modules.set('core.components', { api: { ...previous, async applyComponentTransaction(...args) { liveCalls++; return previous.applyComponentTransaction(...args); } } });
    await f.world.history.redo(); f.frame(); assert.deepEqual(f.snapshot(), f.before); assert.ok(liveCalls > 1);
});

test('a failed reset rolls back earlier members and adds no history entry', async t => {
    const f = await resetFixture(t), count = f.world.history.undoStack.length;
    const commit = f.coordinator.commit; let writes = 0;
    f.coordinator.commit = async (...args) => ++writes === 2 ? false : commit(...args);
    await assert.rejects(editRigStartingPose(f.world, 'model'), /rejected/);
    assert.deepEqual(f.snapshot(), f.edited);
    assert.equal(f.world.history.undoStack.length, count);
    assert.equal(f.world.history.mutating, false);
});

test('cancelling a reset after its first accepted member restores the edited pose', async t => {
    const f = await resetFixture(t), count = f.world.history.undoStack.length, controller = new AbortController();
    let prepared, release, calls = 0;
    const started = new Promise(resolve => { prepared = resolve; });
    const wait = new Promise(resolve => { release = resolve; });
    f.coordinator.preflight = async () => { if (++calls === 2) { prepared(); await wait; } };
    const pending = editRigStartingPose(f.world, 'model', { signal: controller.signal });
    await started; controller.abort(); release();
    await assert.rejects(pending, /abort|cancel/i);
    assert.deepEqual(f.snapshot(), f.edited);
    assert.equal(f.world.history.undoStack.length, count);
});

test('saved pose data survives serialization and refuses changed membership, permissions and corrupt records', async t => {
    const f = await resetFixture(t), host = f.objects.get('hips').data.components[0];
    host.properties.rigStartingPose = JSON.parse(JSON.stringify(host.properties.rigStartingPose));
    const before = f.snapshot();
    f.modelAllowed = false; await assert.rejects(editRigStartingPose(f.world, 'model'), /permission/i); f.modelAllowed = true;
    f.targetAllowed = false; await assert.rejects(editRigStartingPose(f.world, 'model'), /read-only/i); f.targetAllowed = true;
    assert.deepEqual(f.snapshot(), before);
    f.active.delete('head'); await assert.rejects(editRigStartingPose(f.world, 'model'), /controls changed/i); f.active.add('head');
    const entry = host.properties.rigStartingPose.entries[0]; entry.pose.parentObjectId = 'unrelated';
    assert.equal(inspectRigStartingPose(f.world, 'model').canReset, false);
    await assert.rejects(editRigStartingPose(f.world, 'model'), /invalid/i);
    assert.equal(f.world.history.mutating, false);
});
