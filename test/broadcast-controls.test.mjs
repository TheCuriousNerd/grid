// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { BroadcastPanel, createBroadcastCameraGraph, createBroadcastSwitchGraph } from '../src/modules/core/ui/BroadcastPanel.js';
import { CameraDirector } from '../src/modules/core/scene/CameraDirector.js';
import { createCameraComponentDefinition } from '../src/modules/core/components/builtins/CameraComponent.js';
import { createTriggerComponentDefinition } from '../src/modules/core/components/builtins/TriggerComponent.js';
import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
import { ComponentRuntimeManager } from '../src/modules/core/components/ComponentRuntimeManager.js';
import { SpaceManager } from '../src/modules/core/spaces/SpaceManager.js';
import { componentRevision } from '../src/modules/core/components/ComponentTransaction.js';
import { UndoHistory } from '../src/modules/core/ui/UndoHistory.js';

function ids() { let sequence = 0; return () => `broadcast-test-${++sequence}`; }
function camera() {
    const result = new THREE.PerspectiveCamera(67, 16 / 9, 0.2, 800);
    result.position.set(3, 2, 5);
    result.rotation.set(-0.1, 0.8, 0.05, 'YXZ');
    result.updateMatrixWorld(true);
    return result;
}
function entity(record) {
    const mesh = new THREE.Group();
    mesh.position.set(record.data.position.x, record.data.position.y, record.data.position.z);
    mesh.rotation.set(record.data.rotation.x, record.data.rotation.y, record.data.rotation.z);
    return { id: record.data.id, type: record.type, data: structuredClone(record.data), mesh,
        position: mesh.position, rotation: mesh.rotation, scale: mesh.scale };
}
async function settle() { for (let turn = 0; turn < 6; turn++) await new Promise(resolve => setImmediate(resolve)); }

test('saved camera retains its world pose and config through the ordinary space serializer', () => {
    const navigation = camera();
    const parent = new THREE.Object3D(); parent.position.set(10, 1, -4); parent.rotation.y = 0.2;
    parent.add(navigation); parent.updateMatrixWorld(true);
    const graph = createBroadcastCameraGraph(navigation, 'Apartment wide', ids());
    const saved = SpaceManager.prototype._serializeEntity(entity(graph[0]));
    const roundTrip = JSON.parse(JSON.stringify(saved));
    const registry = new ComponentRegistry(); registry.register(createCameraComponentDefinition());
    const component = roundTrip.data.components[0];
    assert.deepEqual(registry.prepare(component, 'object').errors, []);
    assert.equal(component.properties.activationPolicy, 'manual');
    assert.equal(component.properties.fieldOfView, navigation.getEffectiveFOV());
    assert.equal(component.properties.near, 0.2);
    assert.equal(roundTrip.data.name, 'Apartment wide');
    const restored = entity(roundTrip).mesh;
    assert.ok(restored.position.distanceTo(navigation.getWorldPosition(new THREE.Vector3())) < 1e-9);
    assert.ok(restored.quaternion.angleTo(navigation.getWorldQuaternion(new THREE.Quaternion())) < 1e-7);
});

test('camera creation preserves orthographic framing without persisting a live camera object', () => {
    const navigation = new THREE.OrthographicCamera(-8, 8, 5, -5, 0.1, 1000);
    navigation.zoom = 2;
    const [record] = createBroadcastCameraGraph(navigation, '  ', ids());
    const properties = record.data.components[0].properties;
    assert.equal(properties.projection, 'orthographic');
    assert.equal(properties.orthographicSize, 5);
    assert.equal(record.data.name, 'Broadcast camera');
    assert.deepEqual(JSON.parse(JSON.stringify(record)), record);
    assert.throws(() => createBroadcastCameraGraph(null), /unavailable/);
});

test('camera switch button uses reusable serialized trigger actions and requires a saved target', () => {
    const registry = new ComponentRegistry(); registry.register(createTriggerComponentDefinition());
    const [record] = createBroadcastSwitchGraph({ id: 'cam', label: 'Wide', metadata: { target: { id: 'camera-object' } } }, camera(), ids());
    const trigger = record.data.components[0];
    assert.deepEqual(registry.prepare(JSON.parse(JSON.stringify(trigger)), 'object').errors, []);
    assert.equal(trigger.properties.activation, 'single-click');
    assert.equal(trigger.properties.audience, 'owner');
    assert.deepEqual(trigger.properties.actions[0].target, { kind: 'component', objectId: 'camera-object', componentId: 'cam' });
    assert.equal(trigger.properties.actions[0].actionName, 'broadcast');
    assert.throws(() => createBroadcastSwitchGraph(null, camera()), /saved camera/);
});

test('an authored button cuts the armed broadcast without activating the navigation director', async () => {
    const navigation = camera();
    const director = new CameraDirector({ navigationCamera: navigation });
    const registry = new ComponentRegistry();
    registry.register(createCameraComponentDefinition()); registry.register(createTriggerComponentDefinition());
    const makeId = ids();
    const cameraRecord = createBroadcastCameraGraph(navigation, 'Wide', makeId)[0];
    const cameraId = cameraRecord.data.components[0].id;
    const buttonRecord = createBroadcastSwitchGraph({ id: cameraId, label: 'Wide', metadata: { target: { id: cameraRecord.data.id } } }, navigation, makeId)[0];
    cameraRecord.data.owner = buttonRecord.data.owner = 'local-owner';
    const objects = new Map([cameraRecord, buttonRecord].map(record => [record.data.id, entity(record)]));
    const state = { running: false, allowAuthoredSwitches: false };
    const selected = [];
    const scene = { cameraDirector: director, renderer: { domElement: { clientWidth: 1280, clientHeight: 720 } }, api: {
        getBroadcastState: () => state,
        selectBroadcastCamera: (id, options) => { selected.push({ id, options }); return true; }
    } };
    const grid = { modules: { get: id => id === 'core.scene' ? scene
        : id === 'core.entities' ? { api: { get: id => objects.get(id) } }
        : id === 'core.users' ? { api: { getCurrentUser: () => ({ publicKey: 'local-owner' }) } } : null, emit() {} } };
    const manager = new ComponentRuntimeManager(grid, registry, null, { api: {} });
    try {
        for (const object of objects.values()) manager.attachObject(object);
        await settle();
        assert.equal(director.list().length, 1);
        assert.equal(manager.dispatchObjectEvent(buttonRecord.data.id, 'interact'), true);
        await settle(); assert.equal(selected.length, 0, 'closed output cannot be armed by authored actions');
        state.running = true;
        manager.dispatchObjectEvent(buttonRecord.data.id, 'interact');
        await settle(); assert.equal(selected.length, 0, 'running output alone does not grant authored switching');
        state.allowAuthoredSwitches = true;
        manager.dispatchObjectEvent(buttonRecord.data.id, 'interact');
        await settle();
        assert.deepEqual(selected, [{ id: cameraId, options: { source: 'authored' } }]);
        assert.equal(director.getActiveCamera(), navigation);
        assert.equal(director.isNavigationSuspended(), false);
    } finally { manager.destroy(); director.destroy(); }
});

class FakeOutput { constructor() {} destroy() {} }

function installDocument(t) {
    const previous = globalThis.document;
    const document = { activeElement: null };
    class Element {
        constructor(tag) {
            this.tagName = tag; this.children = []; this.style = {}; this.ownerDocument = document;
            this.listeners = new Map(); this.attributes = new Map(); this.value = '';
        }
        append(...items) { this.children.push(...items); }
        appendChild(item) { this.append(item); return item; }
        replaceChildren(...items) { this.children = items; }
        setAttribute(name, value) { this.attributes.set(name, String(value)); }
        addEventListener(name, listener) { this.listeners.set(name, listener); }
        contains(item) { return this === item || this.children.some(child => child.contains(item)); }
        querySelectorAll(tag) { return this.children.flatMap(child => [child, ...child.querySelectorAll(tag)]).filter(child => child.tagName === tag); }
        focus() { document.activeElement = this; }
    }
    document.createElement = tag => new Element(tag);
    globalThis.document = document;
    t.after(() => { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; });
    return document;
}

const descendants = node => [node, ...node.children.flatMap(descendants)];

test('panel camera creation uses atomic permission-aware placement and the current scene API', async () => {
    const navigation = camera();
    const placements = [], selected = [];
    let scene = { camera: navigation, api: { selectBroadcastCamera: id => selected.push(id) } };
    const ui = { spawnEntityGraphFromData: async (...args) => { placements.push(args); return [{ id: args[0][0].data.id }]; } };
    const grid = { modules: { get: id => id === 'core.scene' ? scene : id === 'core.ui' ? { api: ui } : null } };
    const panel = new BroadcastPanel(grid, {}, { Output: FakeOutput });
    const result = await panel.createCamera('Close up');
    assert.equal(placements.length, 1);
    assert.equal(placements[0][0][0].data.name, 'Close up');
    assert.equal(placements[0][2].exactScale, true);
    assert.equal(placements[0][2].signal.aborted, false);
    assert.deepEqual(selected, [result.cameraId]);
    const oldApi = scene.api;
    scene = { camera: navigation, api: { selectBroadcastCamera: id => selected.push(`new:${id}`) } };
    await panel.createCamera('Second');
    assert.match(selected[1], /^new:/);
    assert.notEqual(scene.api, oldApi);
    panel.destroy();
    assert.equal(placements[0][2].signal.aborted, true);
    assert.equal(placements[0][2].isCurrent(), false);
});

test('destroying controls while placement is pending cannot select a stale camera', async () => {
    let finish;
    const selected = [];
    const grid = { modules: { get: id => id === 'core.scene' ? { camera: camera(), api: { selectBroadcastCamera: id => selected.push(id) } }
        : id === 'core.ui' ? { api: { spawnEntityGraphFromData: () => new Promise(resolve => { finish = resolve; }) } } : null } };
    const panel = new BroadcastPanel(grid, {}, { Output: FakeOutput });
    const pending = panel.createCamera('Pending');
    panel.destroy(); finish([{ id: 'late' }]);
    assert.equal(await pending, null);
    assert.deepEqual(selected, []);
});

test('rejected output settings leave the last accepted panel configuration intact', async () => {
    class RejectingOutput extends FakeOutput {
        getState() { return { open: true }; }
        async configure() { throw new Error('Close the output before changing borderless presentation'); }
    }
    const grid = { modules: { get: () => null } };
    const panel = new BroadcastPanel(grid, {}, { Output: RejectingOutput });
    const before = panel.captureState();
    await assert.rejects(panel.configure({ borderless: true }), /Close the output/);
    assert.deepEqual(panel.captureState(), before);
    panel.destroy();
});

test('camera picker cuts to a captured choice and keeps navigation protected from deletion', async t => {
    const document = installDocument(t);
    class OpenOutput extends FakeOutput {
        getState() { return { open: true }; }
    }
    const state = { running: true, cameraId: 'camera-a', cameraAvailable: true, width: 1280, height: 720, fps: 30 };
    const selected = [];
    const api = {
        getBroadcastState: () => state,
        listBroadcastCameras: () => [{ id: 'camera-a', label: 'Wide' }, { id: 'camera-b', label: 'Close up' }],
        selectBroadcastCamera: id => { selected.push(id); state.cameraId = id; return true; }
    };
    const grid = { modules: { get: id => id === 'core.scene' ? { api } : null } };
    const panel = new BroadcastPanel(grid, {}, { Output: OpenOutput });
    t.after(() => panel.destroy());
    const view = panel.build();
    const nodes = descendants(view.content);
    const dropdown = nodes.find(node => node.attributes.get('aria-label') === 'Output camera');
    const choose = id => nodes.find(node => node.attributes.get('data-camera-id') === id);
    assert.equal(dropdown.textContent, 'Wide ▾');
    dropdown.listeners.get('click')();
    assert.equal(dropdown.attributes.get('aria-expanded'), 'true');
    choose('camera-b').listeners.get('click')();
    await settle();
    assert.deepEqual(selected, ['camera-b']);
    assert.equal(state.cameraId, 'camera-b');
    assert.equal(dropdown.textContent, 'Close up ▾');
    assert.equal(dropdown.attributes.get('aria-expanded'), 'false');
    assert.equal(document.activeElement, dropdown);
    choose('').listeners.get('click')();
    await settle();
    assert.deepEqual(selected, ['camera-b', null]);
    assert.equal(dropdown.textContent, 'Follow navigation camera ▾');
    const deletes = nodes.filter(node => node.attributes.get('aria-label')?.startsWith('Delete camera'));
    assert.equal(deletes.length, 2, 'only saved cameras get an X; navigation never does');
    dropdown.listeners.get('keydown')({ key: 'ArrowDown', preventDefault() {} });
    assert.equal(document.activeElement, choose(''));
    const menu = nodes.find(node => node.attributes.get('role') === 'menu');
    menu.listeners.get('keydown')({ key: 'Escape', preventDefault() {} });
    assert.equal(menu.hidden, true);
    assert.equal(document.activeElement, dropdown);
});

test('native output can be closed after rendering fails and panel disposal removes subscriptions', t => {
    installDocument(t);
    class OpenOutput extends FakeOutput {
        getState() { return { open: true }; }
    }
    const listeners = new Map();
    const grid = { modules: {
        get: id => id === 'core.scene' ? { api: {
            getBroadcastState: () => ({ running: false, error: 'Graphics context lost' }),
            listBroadcastCameras: () => []
        } } : null,
        on: (name, listener) => listeners.set(name, listener),
        off: (name, listener) => { if (listeners.get(name) === listener) listeners.delete(name); }
    } };
    let disposedKind = 0;
    const panel = new BroadcastPanel(grid, { registerKind: () => () => disposedKind++ }, { Output: OpenOutput });
    panel.init({ use() {} });
    const view = panel.build();
    const all = node => [node, ...node.children.flatMap(all)];
    const close = all(view.content).find(node => node.tagName === 'button' && node.textContent === 'Close output');
    const borderless = all(view.content).find(node => node.tagName === 'input' && node.type === 'checkbox');
    assert.equal(close.disabled, false, 'a stopped renderer must not strand its native output window');
    assert.equal(borderless.disabled, true, 'changing native window frame requires closing output');
    assert.equal(panel.views.size, 1);
    view.onDispose(); view.onDispose();
    assert.equal(panel.views.size, 0);
    panel.destroy(); panel.destroy();
    assert.equal(listeners.size, 0);
    assert.equal(disposedKind, 1);
});

function deletionHarness({ type = 'core:cube', children = false, confirm = () => true } = {}) {
    const record = createBroadcastCameraGraph(camera(), 'Wide', ids())[0];
    const id = record.data.components[0].id;
    const object = { id: record.data.id, type, data: record.data };
    const objects = new Map([[object.id, object]]);
    if (children) objects.set('child', { id: 'child', data: { components: [{ type: 'parent-attachment', enabled: false, properties: { parentObjectId: object.id } }] } });
    const state = { running: true, cameraId: id };
    const navigation = camera(), source = camera();
    let allowed = true, deleteAllowed = true, useNavigation = false, restoredWithNewApi = 0, entityRemovals = 0, activeLayer = 1;
    let currentUser = 'owner';
    const confirmations = [];
    const revision = (target = { id: object.id }) => componentRevision(objects.get(target.id)?.data.components);
    const assertRevision = (target, expected) => {
        if (expected !== revision(target)) throw new Error('Component edit conflict');
    };
    const api = {
        getComponents: target => structuredClone(objects.get(target.id)?.data.components || []),
        getComponentRevision: revision,
        getComponentsWithRevision: target => ({ target, components: structuredClone(objects.get(target.id)?.data.components || []), revision: revision(target) }),
        removeComponent(target, componentId, options) {
            if (!allowed) return false;
            assertRevision(target, options.expectedRevision);
            const live = objects.get(target.id);
            live.data.components = live.data.components.filter(component => component.id !== componentId);
            return true;
        },
        async restoreComponentsSnapshot(target, snapshot, options) {
            if (!allowed) return false;
            assertRevision(target, options.expectedRevision);
            objects.get(target.id).data.components = structuredClone(snapshot);
            return true;
        }
    };
    let componentsApi = api;
    const scene = { camera: navigation, navigationCamera: navigation,
        cameraDirector: { getCamera: () => useNavigation ? navigation : source },
        api: {
            getBroadcastState: () => state,
            listBroadcastCameras: () => objects.get(object.id)?.data.components.some(component => component.id === id)
                ? [{ id, label: 'Wide', metadata: { target: { kind: 'object', id: object.id } } }] : [],
            selectBroadcastCamera: cameraId => { state.cameraId = cameraId; }
        }
    };
    const modules = new Map();
    const grid = { modules: { get: id => modules.get(id) } };
    const history = new UndoHistory(grid);
    const ui = {
        confirm: options => { confirmations.push(options); return confirm(options); },
        inspectActiveWorld: ({ entityId }) => ({ activeLayer,
            context: { type: 'personal', owner: currentUser, targetLayer: activeLayer },
            entities: objects.has(entityId) ? [{ id: entityId, canModify: allowed, canDelete: deleteAllowed }] : [] }),
        runWorldMutation: work => history.runMutation(work),
        registerUndo: entry => { history.push(entry); return true; },
        removeEntity(key, label) {
            if (!deleteAllowed || key !== object.id) return false;
            entityRemovals++; objects.delete(key);
            history.push({ label, undo: () => objects.set(key, object), redo: () => objects.delete(key) });
            return true;
        }
    };
    modules.set('core.ui', { api: ui });
    modules.set('core.scene', scene);
    modules.set('core.entities', { api: { get: key => objects.get(key), getAll: () => [...objects.values()] } });
    modules.set('core.components', { get api() { return componentsApi; } });
    modules.set('core.spaces', { api: { getActiveEntityIds: () => new Set(objects.keys()) } });
    modules.set('core.users', { api: { getCurrentUser: () => ({ publicKey: currentUser }) } });
    const panel = new BroadcastPanel(grid, {}, { Output: FakeOutput });
    return { panel, id, state, object, objects, modules, ui, confirmations, history, get entityRemovals() { return entityRemovals; },
        get restoredWithNewApi() { return restoredWithNewApi; },
        deny: () => { allowed = deleteAllowed = false; },
        denyModify: () => { allowed = false; }, denyDelete: () => { deleteAllowed = false; },
        protectNavigation: () => { useNavigation = true; },
        changeWorld: layer => { activeLayer = layer; }, changeUser: key => { currentUser = key; },
        replaceComponentsApi: () => { componentsApi = { ...api, async restoreComponentsSnapshot(...args) {
            restoredWithNewApi++; return api.restoreComponentsSnapshot(...args);
        } }; }
    };
}

function pendingDeletion(options = {}) {
    let decide;
    const confirmation = new Promise(resolve => { decide = resolve; });
    const harness = deletionHarness({ ...options, confirm: () => confirmation });
    harness.decide = decide;
    return harness;
}

test('camera X deletes a standalone camera through world history, blanks its selection and can undo', async t => {
    installDocument(t);
    const h = pendingDeletion({ type: 'core:group' });
    t.after(() => h.panel.destroy());
    const view = h.panel.build();
    const remove = descendants(view.content).find(node => node.attributes.get('aria-label') === 'Delete camera Wide');
    assert.equal(remove.disabled, false);
    remove.listeners.get('click')(); await settle();
    assert.equal(h.confirmations.length, 1, 'the real X listener must request confirmation');
    assert.equal(h.confirmations[0].signal, h.panel.lifecycle.signal);
    assert.match(h.confirmations[0].message, /Wide/);
    assert.match(h.confirmations[0].message, /empty camera object/);
    assert.match(h.confirmations[0].message, /will go blank/);
    assert.match(h.confirmations[0].message, /navigation view will not be shown/);
    assert.equal(h.entityRemovals, 0, 'opening confirmation must not delete or reserve history');
    assert.equal(h.history.mutating, false);
    assert.equal(h.history.undoStack.length, 0);
    h.decide(true); await settle();
    assert.equal(h.entityRemovals, 1);
    assert.equal(h.objects.has(h.object.id), false);
    assert.equal(h.state.cameraId, h.id, 'deleting the active shot must not expose the navigation view');
    const trigger = descendants(view.content).find(node => node.attributes.get('aria-label') === 'Output camera');
    assert.equal(trigger.textContent, 'Selected camera unavailable ▾');
    assert.equal(await h.history.undo(), true);
    h.panel.refresh();
    assert.equal(trigger.textContent, 'Wide ▾');
    assert.equal(h.objects.has(h.object.id), true);
    assert.equal(await h.history.redo(), true);
    assert.equal(h.objects.has(h.object.id), false);
});

test('deleting a camera on a populated group preserves children and uses revision-checked live component history', async t => {
    const h = deletionHarness({ type: 'core:group', children: true });
    t.after(() => h.panel.destroy());
    await h.panel.removeCamera(h.id);
    assert.match(h.confirmations[0].message, /only the Camera component/);
    assert.match(h.confirmations[0].message, /other content stay/);
    assert.equal(h.entityRemovals, 0);
    assert.equal(h.objects.size, 2);
    assert.deepEqual(h.object.data.components, []);
    h.replaceComponentsApi();
    assert.equal(await h.history.undo(), true);
    assert.equal(h.object.data.components[0].id, h.id);
    assert.equal(await h.history.redo(), true);
    assert.equal(h.restoredWithNewApi, 2, 'history resolves the replacement module API');
    h.object.data.components.push({ id: 'external-edit', type: 'unknown-addon', properties: {} });
    assert.equal(await h.history.undo(), false, 'concurrent component edits are preserved');
    assert.equal(h.object.data.components[0].id, 'external-edit');
});

test('navigation cameras, stale IDs, edit rejection and a busy world history cannot delete anything', async t => {
    const h = deletionHarness(); t.after(() => h.panel.destroy());
    await assert.rejects(h.panel.removeCamera(null), /navigation camera is protected/);
    await assert.rejects(h.panel.removeCamera('missing'), /navigation camera is protected/);
    h.protectNavigation();
    await assert.rejects(h.panel.removeCamera(h.id), /navigation camera is protected/);
    const other = deletionHarness(); t.after(() => other.panel.destroy());
    other.history.busy = true;
    await assert.rejects(other.panel.removeCamera(other.id), /already in progress/);
    other.history.busy = false; other.deny();
    await assert.rejects(other.panel.removeCamera(other.id), /edit permissions/);
    assert.equal(other.object.data.components[0].id, other.id);
    assert.equal(other.history.undoStack.length, 0);
});

test('cancelling camera confirmation leaves the camera, output selection and undo history untouched', async t => {
    for (const type of ['core:group', 'core:cube']) {
        const h = pendingDeletion({ type }); t.after(() => h.panel.destroy());
        const pending = h.panel.removeCamera(h.id);
        assert.equal(h.confirmations.length, 1);
        assert.equal(await h.panel.removeCamera(h.id), false, 'a second view cannot start a competing deletion');
        h.decide(false);
        assert.equal(await pending, false);
        assert.equal(h.object.data.components[0].id, h.id);
        assert.equal(h.objects.has(h.object.id), true);
        assert.equal(h.state.cameraId, h.id);
        assert.equal(h.history.undoStack.length, 0);
    }
});

test('unavailable confirmation, UI replacement and lifecycle cancellation cannot authorize deletion', async t => {
    const missing = deletionHarness(); t.after(() => missing.panel.destroy());
    delete missing.ui.confirm;
    assert.equal(await missing.panel.removeCamera(missing.id), false);
    assert.equal(missing.object.data.components.length, 1);
    for (const change of [
        h => h.panel.destroy(),
        h => h.panel.lifecycle.abort(),
        h => h.modules.delete('core.ui'),
        h => h.modules.set('core.ui', { api: { ...h.ui } })
    ]) {
        const h = pendingDeletion({ type: 'core:group' }); t.after(() => h.panel.destroy());
        const pending = h.panel.removeCamera(h.id);
        change(h);
        h.decide(true); // A late or faulty dialog result is never sufficient.
        assert.equal(await pending, false);
        assert.equal(h.entityRemovals, 0);
        assert.equal(h.object.data.components[0].id, h.id);
        assert.equal(h.history.undoStack.length, 0);
    }
});

test('confirmation cannot delete a replacement object or a camera edited while the dialog is open', async t => {
    for (const change of [
        h => h.objects.set(h.object.id, { ...h.object, data: structuredClone(h.object.data) }),
        h => { h.object.data.components[0].properties.fieldOfView = 42; },
        h => { h.object.data.name = 'A different shot'; }
    ]) {
        const h = pendingDeletion({ type: 'core:group' }); t.after(() => h.panel.destroy());
        const pending = h.panel.removeCamera(h.id);
        change(h); h.decide(true);
        await assert.rejects(pending, /changed.*deletion again/);
        assert.equal(h.entityRemovals, 0);
        assert.equal(h.objects.get(h.object.id).data.components[0].id, h.id);
        assert.equal(h.history.undoStack.length, 0);
    }
});

test('confirmation cannot cross module reload, active world or profile boundaries', async t => {
    for (const change of [
        h => h.replaceComponentsApi(),
        h => { h.modules.get('core.components').registry = {}; },
        h => h.modules.set('core.entities', { ...h.modules.get('core.entities') }),
        h => h.modules.set('core.spaces', { ...h.modules.get('core.spaces') }),
        h => h.changeWorld(2),
        h => h.changeUser('replacement-profile')
    ]) {
        const h = pendingDeletion(); t.after(() => h.panel.destroy());
        const pending = h.panel.removeCamera(h.id);
        change(h); h.decide(true);
        await assert.rejects(pending, /changed.*deletion again/);
        assert.equal(h.object.data.components[0].id, h.id);
        assert.equal(h.history.undoStack.length, 0);
    }
});

test('revoked delete or component-edit permission is rechecked after camera confirmation', async t => {
    for (const type of ['core:group', 'core:cube']) {
        const h = pendingDeletion({ type }); t.after(() => h.panel.destroy());
        const pending = h.panel.removeCamera(h.id);
        if (type === 'core:group') h.denyDelete(); else h.denyModify();
        h.decide(true);
        await assert.rejects(pending, /edit permissions/);
        assert.equal(h.entityRemovals, 0);
        assert.equal(h.object.data.components[0].id, h.id);
        assert.equal(h.history.undoStack.length, 0);
    }
});

test('camera deletion checks the permission matching its approved scope', async t => {
    const standalone = deletionHarness({ type: 'core:group' }); t.after(() => standalone.panel.destroy());
    standalone.denyModify();
    assert.equal(await standalone.panel.removeCamera(standalone.id), true,
        'a permitted whole-object delete does not require component-edit permission');
    const attached = deletionHarness(); t.after(() => attached.panel.destroy());
    attached.denyDelete();
    assert.equal(await attached.panel.removeCamera(attached.id), true,
        'a component-only edit does not require deleting the preserved host');
    assert.equal(attached.objects.has(attached.object.id), true);
});

test('new or removed children cannot change the deletion scope approved for a camera', async t => {
    for (const scenario of [
        { children: false, change: h => h.objects.set('new-child', { id: 'new-child', data: { components: [
            { type: 'parent-attachment', properties: { parentObjectId: h.object.id } }
        ] } }) },
        { children: true, change: h => h.objects.delete('child') },
        { children: true, change: h => h.objects.set('new-child', { id: 'new-child', data: { components: [
            { type: 'parent-attachment', properties: { parentObjectId: h.object.id } }
        ] } }) }
    ]) {
        const h = pendingDeletion({ type: 'core:group', children: scenario.children }); t.after(() => h.panel.destroy());
        const pending = h.panel.removeCamera(h.id);
        scenario.change(h); h.decide(true);
        await assert.rejects(pending, /deletion scope changed/);
        assert.equal(h.entityRemovals, 0);
        assert.equal(h.objects.has(h.object.id), true);
        assert.equal(h.object.data.components[0].id, h.id);
        assert.equal(h.history.undoStack.length, 0);
    }
});

test('camera deletion revalidates again inside a delayed world mutation boundary', async t => {
    const h = deletionHarness(); t.after(() => h.panel.destroy());
    let enterMutation;
    h.ui.runWorldMutation = work => new Promise((resolve, reject) => {
        enterMutation = () => h.history.runMutation(work).then(resolve, reject);
    });
    const pending = h.panel.removeCamera(h.id);
    while (!enterMutation) await Promise.resolve();
    assert.equal(h.confirmations.length, 1);
    h.deny(); enterMutation();
    await assert.rejects(pending, /edit permissions/);
    assert.equal(h.object.data.components[0].id, h.id);
    assert.equal(h.history.undoStack.length, 0);
});

test('component-only deletion preserves a moving host and does not treat its pose as the camera revision', async t => {
    const h = pendingDeletion(); t.after(() => h.panel.destroy());
    const pending = h.panel.removeCamera(h.id);
    h.object.data.position = { x: 10, y: 2, z: 3 };
    h.decide(true);
    assert.equal(await pending, true);
    assert.equal(h.entityRemovals, 0);
    assert.deepEqual(h.object.data.position, { x: 10, y: 2, z: 3 });
    assert.deepEqual(h.object.data.components, []);
    assert.equal(await h.history.undo(), true);
    assert.deepEqual(h.object.data.position, { x: 10, y: 2, z: 3 });
    assert.equal(h.object.data.components[0].id, h.id);
});

test('alpha window settings survive a controls reload, force borderless and stay locked while output is open', t => {
    installDocument(t);
    class OpenOutput extends FakeOutput { getState() { return { open: true }; } }
    const grid = { modules: { get: () => null, on() {}, off() {} } };
    const panel = new BroadcastPanel(grid, { registerKind: () => () => {} }, { Output: OpenOutput });
    t.after(() => panel.destroy());
    panel.init({ use() {} }, { options: { width: 1280, height: 720, transparent: true } });
    assert.equal(panel.captureState().options.transparent, true);
    assert.equal(panel.captureState().options.borderless, true);
    const view = panel.build();
    const alpha = descendants(view.content).find(node => node.attributes.get('aria-label') === 'Transparent background (alpha)');
    assert.equal(alpha.checked, true);
    assert.equal(alpha.disabled, true);
});
