// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { GroupTransformAdapter } from '../src/modules/core/ui/GroupTransformAdapter.js';
import { SelectionBoxHelper } from '../src/modules/core/ui/SelectionBoxHelper.js';

const entity = x => ({ position: new THREE.Vector3(x, 2, 0), rotation: new THREE.Euler(), scale: new THREE.Vector3(1, 1, 1) });
const close = (a, b) => assert.ok(a.distanceTo(b) < 1e-8, `${a.toArray()} ≈ ${b.toArray()}`);
test('group pivot translates, rotates and scales offsets about the selection center without reparenting', () => {
    const a = entity(-2), b = entity(2);
    const group = new GroupTransformAdapter([a, b]);
    close(group.center, new THREE.Vector3(0, 2, 0));
    group.proxy.position.x = 5;
    group.proxy.rotation.y = Math.PI / 2;
    group.proxy.scale.setScalar(2);
    group.apply();
    close(a.position, new THREE.Vector3(5, 2, 4));
    close(b.position, new THREE.Vector3(5, 2, -4));
    close(a.scale, new THREE.Vector3(2, 2, 2));
    assert.ok(Math.abs(a.rotation.y - Math.PI / 2) < 1e-8);
    group.apply();
    close(a.position, new THREE.Vector3(5, 2, 4));
});
test('Flatland group deltas preserve canonical orientations and scale', () => {
    const a = entity(-2), b = entity(2);
    a.rotation.x = 0.4; b.rotation.z = 0.7;
    const initial = new THREE.Quaternion().setFromEuler(a.rotation);
    const group = new GroupTransformAdapter([a, b], e => new THREE.Matrix4().compose(e.position,
        new THREE.Quaternion().setFromEuler(new THREE.Euler(-Math.PI / 2, 0, 0)), e.scale));
    group.proxy.rotation.y = Math.PI / 2;
    group.proxy.scale.x = 3;
    group.apply();
    close(a.position, new THREE.Vector3(0, 2, 6));
    close(b.position, new THREE.Vector3(0, 2, -6));
    assert.ok(new THREE.Quaternion().setFromEuler(a.rotation).angleTo(
        new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2).multiply(initial)) < 1e-7);
});
test('selection interior is opt-in, bounded by ray distance and follows updated bounds', () => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    const helper = new SelectionBoxHelper(mesh, 0x44aaff, { entityId: 'test' });
    const ray = new THREE.Raycaster(new THREE.Vector3(0, 0, 5), new THREE.Vector3(0, 0, -1));
    helper.material.resolution.set(1000, 1000);
    // An interior hit is independent of a screen-space line/camera raycast.
    helper.dragInterior = true;
    assert.equal(ray.intersectObject(helper, false)[0].distance, 4);
    ray.far = 3; assert.equal(ray.intersectObject(helper, false).length, 0);
    ray.far = 100; mesh.position.x = 5; helper.update();
    assert.equal(ray.intersectObject(helper, false).length, 0);
    helper.dispose(); mesh.geometry.dispose(); mesh.material.dispose();
});

test('group interior spans empty gaps without rechecking permission every frame', async () => {
    const { WorldInteractions } = await import('../src/modules/core/ui/WorldInteractions.js');
    const world = Object.create(WorldInteractions.prototype);
    const scene = new THREE.Scene();
    let permissionChecks = 0;
    const selection = new Map();
    for (const x of [-2, 2]) {
        const e = entity(x); e.id = String(x); e.data = {};
        e.mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1)); e.mesh.position.copy(e.position);
        const helper = new SelectionBoxHelper(e.mesh, 0x44aaff, { entityId: e.id });
        selection.set(e.id, { entity: e, helper });
    }
    Object.assign(world, { selection, selectionBoxDragInterior: true,
        grid: { modules: { get: () => ({ scene }) } },
        _canLocally: () => { permissionChecks++; return true; } });
    for (let i = 0; i < 5; i++) world._updateSelectionGroupHelper();
    assert.equal(permissionChecks, 1);
    const ray = new THREE.Raycaster(new THREE.Vector3(0, 2, 5), new THREE.Vector3(0, 0, -1));
    assert.equal(ray.intersectObject(world._selectionGroupHelper, false).length, 1);
    world.selectionBoxDragInterior = false; world._updateSelectionGroupHelper();
    assert.equal(scene.children.length, 0);
    assert.equal(world._selectionGroupHelper, null);
    for (const { entity: e, helper } of selection.values()) { helper.dispose(); e.mesh.geometry.dispose(); e.mesh.material.dispose(); }
});

test('Escape clears selection and consumes the menu binding; the next press opens the menu', async (t) => {
    const { WorldInteractions } = await import('../src/modules/core/ui/WorldInteractions.js');
    const { InputController } = await import('../src/modules/core/input/InputController.js');
    const world = Object.create(WorldInteractions.prototype);
    let disposed = 0, menus = 0;
    world.selection = new Map([['a', { helper: { removeFromParent() {}, dispose() { disposed++; } } }]]);
    const previousWindow = globalThis.window;
    globalThis.window = { addEventListener() {}, removeEventListener() {} };
    const input = new InputController();
    t.after(() => {
        input.dispose();
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });
    input.bind('Escape', 'toggleMainMenu');
    input.on('toggleMainMenu', () => { menus++; });
    const press = (options = {}) => {
        const event = { key: 'Escape', code: 'Escape', defaultPrevented: false,
            preventDefault() { this.defaultPrevented = true; }, stopImmediatePropagation() {}, ...options };
        world._onGlobalKeyDown(event);
        input.onKeyDown(event);
        input.onKeyUp(event);
        return event;
    };
    assert.equal(press().defaultPrevented, true);
    assert.equal(world.selection.size, 0);
    assert.equal(disposed, 1);
    assert.equal(menus, 0);
    press({ repeat: true }); assert.equal(menus, 0, 'holding Escape does not open the menu');
    press(); assert.equal(menus, 1, 'a separate Escape press retains the menu shortcut');
});

test('Escape cancels an active marquee and clears its selection', async () => {
    const { WorldInteractions } = await import('../src/modules/core/ui/WorldInteractions.js');
    const world = Object.create(WorldInteractions.prototype);
    world.boxState = { active: true };
    world.selection = new Map([['a', { helper: { removeFromParent() {}, dispose() {} } }]]);
    world._endBoxSelect = () => { world.boxState = null; };
    let consumed = false;
    world._onBoxKeyDown({ key: 'Escape', preventDefault() { consumed = true; }, stopImmediatePropagation() {} });
    assert.equal(consumed, true);
    assert.equal(world.boxState, null);
    assert.equal(world.selection.size, 0);
});
