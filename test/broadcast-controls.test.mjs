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

test('changing the camera dropdown cuts to the new camera before its busy refresh', async t => {
    const previousDocument = globalThis.document;
    class Element {
        constructor(tag) {
            this.tagName = tag; this.children = []; this.style = {};
            this.listeners = new Map(); this.attributes = new Map(); this.value = '';
        }
        append(...items) { this.children.push(...items); }
        replaceChildren(...items) { this.children = items; }
        setAttribute(name, value) { this.attributes.set(name, value); }
        addEventListener(name, listener) { this.listeners.set(name, listener); }
    }
    globalThis.document = { createElement: tag => new Element(tag) };
    t.after(() => { if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument; });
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
    const all = node => [node, ...node.children.flatMap(all)];
    const dropdown = all(view.content).find(node => node.attributes.get('aria-label') === 'Output camera');
    assert.equal(dropdown.value, 'camera-a');
    dropdown.value = 'camera-b';
    dropdown.listeners.get('change')({ target: dropdown });
    await settle();
    assert.deepEqual(selected, ['camera-b']);
    assert.equal(state.cameraId, 'camera-b');
    assert.equal(dropdown.value, 'camera-b');
    dropdown.value = '';
    dropdown.listeners.get('change')({ target: dropdown });
    await settle();
    assert.deepEqual(selected, ['camera-b', null]);
    assert.equal(dropdown.value, '', 'navigation fallback remains selectable through the same listener');
});

test('native output can be closed after rendering fails and panel disposal removes subscriptions', t => {
    const previousDocument = globalThis.document;
    class Element {
        constructor(tag) { this.tagName = tag; this.children = []; this.style = {}; this.listeners = new Map(); this.value = ''; }
        append(...items) { this.children.push(...items); }
        replaceChildren(...items) { this.children = items; }
        setAttribute() {}
        addEventListener(name, listener) { this.listeners.set(name, listener); }
    }
    globalThis.document = { createElement: tag => new Element(tag) };
    t.after(() => { if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument; });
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
