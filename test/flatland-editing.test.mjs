import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { WorldInteractions } from '../src/modules/core/ui/WorldInteractions.js';
import SceneModule from '../src/modules/core/scene/index.js';
import { FlatlandDepthManager } from '../src/core/FlatlandDepth.js';
import { TEXT_DEPTH } from '../src/core/surfaceDepth.js';
import { nextStrokeOrder, strokeOrder } from '../src/core/FlatlandDrawingOrder.js';
import { StrokeEntity } from '../src/modules/core/entities/default/StrokeEntity.js';
import { PrimitiveEntity } from '../src/modules/core/entities/default/PrimitiveEntity.js';
import { CubeEntity } from '../src/modules/core/entities/default/CubeEntity.js';

const WIDTH = 1280, HEIGHT = 800;

function canvas(t, { viewHeight = 20, flatland = true } = {}) {
    const saved = globalThis.window;
    globalThis.window = { innerWidth: WIDTH, innerHeight: HEIGHT, addEventListener() {}, removeEventListener() {} };
    t.after(() => { globalThis.window = saved; });
    const camera = new THREE.OrthographicCamera();
    const scene = Object.assign(Object.create(SceneModule), {
        flatlandCamera: camera, flatlandPlayerPosition: new THREE.Vector3(), flatlandViewHeight: viewHeight,
        viewMode: 'flatland', renderer: {}, _groundFlatlandPlayer() {}, _scheduleFlatlandViewHeightPersist() {}
    });
    scene.grid = { modules: { emit() {}, get: () => null } };
    scene.api = {
        getInteractionCamera: () => camera,
        isFlatlandPresentationActive: () => flatland,
        getPlacementScaleMultiplier: () => viewHeight / 10,
        setFlatlandViewHeight: SceneModule.api.setFlatlandViewHeight.bind(scene)
    };
    scene._syncFlatlandCamera();
    const interactions = Object.assign(Object.create(WorldInteractions.prototype), {
        grid: { modules: { get: id => id === 'core.scene' ? scene : null } },
        _previewTransformEdit() {}, _updateDropTargetHighlight() {}, _updateDomDropHover() {},
        _beginTransformEdit: () => [], _clearSelection() {}
    });
    const unit = () => scene.flatlandViewHeight / HEIGHT;
    const screen = ({ x, z }) => [
        WIDTH / 2 + (x - scene.flatlandPlayerPosition.x) / unit(),
        HEIGHT / 2 + (z - scene.flatlandPlayerPosition.z) / unit()];
    // The part of a press that matters here: the grab point and its distance.
    const grab = (...positions) => {
        const members = positions.map(([x, y, z]) => ({ entity: {
            position: new THREE.Vector3(x, y, z), rotation: new THREE.Euler(), data: {}, type: 'core:cube' } }));
        const grabPoint = members[0].entity.position.clone().setY(positions[0][1] + 1);
        const [lastX, lastY] = screen(grabPoint);
        interactions.dragState = { members, grabPoint, active: false, lastX, lastY, startX: lastX, startY: lastY,
            camYaw: interactions._cameraYaw(camera), distance: interactions._carryDistance(camera, grabPoint) };
        return members.map(member => member.entity);
    };
    const move = (x, z, shiftKey = false) => {
        const [clientX, clientY] = screen({ x, z });
        interactions._onDragMouseMove({ clientX, clientY, shiftKey });
    };
    return { scene, camera, interactions, grab, move, screen };
}

const close = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-6, `${message}: ${actual} vs ${expected}`);

for (const viewHeight of [20, 250]) {
    test(`a Flatland drag keeps every object at its exact height (view height ${viewHeight})`, t => {
        const h = canvas(t, { viewHeight });
        const far = viewHeight * 0.7;
        const [lead, other] = h.grab([far, 0.5, -far / 3], [far - 2, 3.25, 0]);
        h.move(-far / 2, far / 3);
        close(lead.position.x, -far / 2, 'follows the cursor in x');
        close(lead.position.z, far / 3, 'follows the cursor in z');
        assert.equal(lead.position.y, 0.5);
        assert.equal(other.position.y, 3.25);
        h.scene.flatlandPlayerPosition.y = 4;
        h.scene._syncFlatlandCamera();
        h.move(1.3, 0.2, true);
        assert.deepEqual(lead.position.toArray(), [1.5, 0.5, 0], 'snapping stays on the canvas');
        assert.equal(other.position.y, 3.25);
    });
}

test('the wheel zooms the canvas during a Flatland drag and the object stays under the cursor', t => {
    const h = canvas(t);
    const [cube] = h.grab([4, 0.5, 3]);
    const wheel = deltaY => {
        let prevented = false;
        const [clientX, clientY] = [h.interactions.dragState.lastX, h.interactions.dragState.lastY];
        h.interactions._onDragWheel({ deltaY, clientX, clientY, preventDefault() { prevented = true; } });
        assert.ok(prevented);
    };
    wheel(100);
    assert.ok(h.scene.flatlandViewHeight > 20);
    assert.equal(h.interactions.dragState.active, false, 'zooming alone does not pick the object up');
    h.move(6, 1);
    wheel(-100);
    wheel(-100);
    assert.ok(h.scene.flatlandViewHeight < 20);
    close(cube.position.x, 6, 'x');
    close(cube.position.z, 1, 'z');
    assert.equal(cube.position.y, 0.5);
});

test('an orthographic authored camera carries by depth, and 3D carries keep their distance rule', t => {
    const h = canvas(t, { flatland: false });
    const [cube] = h.grab([6, 0.5, 2]);
    h.move(-3, 1);
    close(cube.position.y, 0.5, 'depth along the view');
    const camera = new THREE.PerspectiveCamera();
    assert.equal(h.interactions._carryDistance(camera, new THREE.Vector3(3, 4, 0)), 5);
});

test('shapes added in Flatland rest on the clicked ground, square to the grid, at any zoom', async t => {
    const types = ['core:cube', 'core:sphere', 'core:pyramid', 'core:cylinder', 'core:plane', 'core:capsule', 'core:torus'];
    for (const viewHeight of [10, 20, 250]) {
        const h = canvas(t, { viewHeight });
        for (const type of types) {
            let data;
            h.interactions.spawnEntityFromData = async (_type, value) => { data = value; };
            await h.interactions._spawn(type, { x: 3, y: 2, z: 4 });
            assert.deepEqual(data.rotation, { x: 0, y: 0, z: 0 });
            const scale = viewHeight / 10;
            const entity = new (type === 'core:cube' ? CubeEntity : PrimitiveEntity)('shape', type,
                { ...data, scale: { x: scale, y: scale, z: scale } }, h.interactions.grid);
            await entity.onCreate();
            entity.mesh.updateMatrixWorld(true);
            const bottom = new THREE.Box3().setFromObject(entity.mesh, true).min.y;
            assert.ok(Math.abs(bottom - (type === 'core:plane' ? 2.005 : 2)) < 1e-6 * scale + 1e-6, `${type} at ${viewHeight}: ${bottom}`);
        }
    }
    const spatial = canvas(t, { flatland: false });
    let data;
    spatial.interactions.spawnEntityFromData = async (_type, value) => { data = value; };
    await spatial.interactions._spawn('core:cube', { x: 1, y: 0, z: 1 });
    assert.deepEqual(data, { position: { x: 1, y: 0.5, z: 1 } }, 'the 3D view still faces new shapes to the viewer');
});

async function stroke(id, points, order, extra = {}) {
    const [x, z] = points[0];
    const entity = new StrokeEntity(id, 'core:stroke', {
        position: { x, y: 0.01, z }, rotation: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 },
        strokePoints: points.map(point => [point[0] - x, 0, point[1] - z]), strokeNormal: [0, 1, 0],
        strokeWidth: 0.04, color: '#ffcc00', ...(order ? { strokeOrder: order } : {}), ...extra
    }, { modules: { get: () => null } });
    await entity.onCreate();
    return entity;
}
const box = (left, top, right, bottom) => [[left, top], [right, top], [right, bottom], [left, bottom], [left, top]];
const cube = (id, x, z) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
    mesh.position.set(x, 0.5, z);
    return { id, type: 'core:cube', data: {}, mesh };
};
function stacking(entities, depth = new FlatlandDepthManager()) {
    const camera = new THREE.OrthographicCamera(-20, 20, 10, -10, 0.1, 25000);
    camera.position.y = 250;
    depth.apply(entities, camera);
    const order = [...depth.ranks].sort((a, b) => a[1] - b[1]).map(([id]) => id);
    depth.restore();
    return order;
}

test('a new drawing covers the older drawing it meets whichever way it was drawn', async () => {
    const card = await stroke('card', box(0, 5, 10, 15), 1, { strokeFill: '#ffcc00' });
    const down = await stroke('down', [[3, 2], [3, 9]], 2);
    const up = await stroke('up', [[6, 9], [6, 2]], 3);
    assert.deepEqual(stacking([up, down, card]), ['card', 'down', 'up']);
    const reloaded = await stroke('down', [[3, 2], [3, 9]], JSON.parse(JSON.stringify(down.data)).strokeOrder);
    assert.deepEqual(stacking([reloaded, card]), ['card', 'down'], 'the saved rank is enough');
    card.data.flatlandOrder = 1;
    assert.deepEqual(stacking([down, card]), ['down', 'card'], 'an explicit Flatland order still wins');
});

test('drawings that do not meet, older saves, and other objects keep the anchor rule', async () => {
    const card = await stroke('card', box(0, 15, 10, 5), 1, { strokeFill: '#ffcc00' });
    const apart = await stroke('apart', [[20, 2], [20, 9]], 2);
    const table = cube('table', 20, 10);
    assert.deepEqual(stacking([card, apart, table]), ['apart', 'table', 'card']);
    const legacy = [await stroke('old', box(0, 5, 10, 15), 0, { strokeFill: '#ffcc00' }), await stroke('line', [[3, 2], [3, 9]], 0)];
    assert.deepEqual(stacking(legacy), ['line', 'old']);

    const room = await stroke('room', box(0, 15, 10, 5), 1);
    const rug = await stroke('rug', box(3, 7, 7, 12), 2, { strokeFill: '#123456' });
    const chair = cube('chair', 5, 10);
    assert.deepEqual(stacking([room, rug, chair]), ['rug', 'chair', 'room'],
        'an empty outline around a drawing does not lift it over furniture');
});

test('only drawings whose ink or fill really meets are lifted', async () => {
    const lifted = async (older, newer) => {
        const [first, second] = [await stroke('older', ...older), await stroke('newer', ...newer)];
        return stacking([first, second]).at(-1) === 'newer';
    };
    const filled = { strokeFill: '#ffcc00' };
    const slope = [[0, 10], [10, 0]];
    assert.equal(await lifted([slope, 1], [[[0, 9], [9, 0]], 2]), false, 'parallel diagonals overlap only in their boxes');
    assert.equal(await lifted([slope, 1], [[[0, 9.97], [9.97, 0]], 2]), true, 'pen widths that touch do meet');
    assert.equal(await lifted([slope, 1], [[[3, 3], [8, 8]], 2]), true, 'crossing ink');
    const triangle = [[0, 10], [10, 0], [0, 0], [0, 10]];
    assert.equal(await lifted([triangle, 1, filled], [[[8, 8], [9, 9]], 2]), false, 'beside a slanted fill');
    assert.equal(await lifted([triangle, 1, filled], [[[2, 2], [3, 3]], 2]), true, 'wholly inside a fill');
    assert.equal(await lifted([[[5, 8], [6, 8]], 1], [box(0, 0, 10, 10), 2, filled]), true, 'a fill drawn around older ink');
    const ring = { strokeRegion: true, strokeBreaks: [4] };
    const frame = [[0, 10], [10, 10], [10, 0], [0, 0], [3, 7], [7, 7], [7, 3], [3, 3]];
    assert.equal(await lifted([frame, 1, ring], [[[4, 5], [6, 5]], 2]), false, 'inside the hole of a composite fill');
    assert.equal(await lifted([frame, 1, ring], [[[1, 5], [2, 5]], 2]), true, 'on its painted part');
    const inner = [[4, 9.98], [9.98, 9.98], [9.98, 0.02], [0.02, 0.02], [0.02, 9.98]];
    assert.equal(await lifted([box(0, 10, 10, 0), 1], [inner.map(([x, z]) => [x, z]), 2, { strokeRegion: true }]), false,
        'a bucket fill that only shares an edge with its outline');

    const region = { strokeRegion: true, strokeBreaks: [] };
    const block = (left, top, right, bottom) => box(left, top, right, bottom).slice(0, 4);
    assert.equal(await lifted([block(-5, 1, 5, -1), 1, region], [block(-1, -5, 1, 5), 2, region]), true,
        'two bucket fills crossing with no corner inside each other');
    assert.equal(await lifted([block(0, 5, 5, 0), 1, region], [block(5, 0, 10, 5), 2, region]), false,
        'two bucket fills side by side');
    assert.equal(await lifted([block(0, 5, 5, 0), 1, region], [block(4.9999, 0, 10, 5), 2, region]), false,
        'an edge shared within rounding');
    assert.equal(await lifted([block(0, 5, 5, 0), 1, region], [[[0, 2], [3, 3], [3, 1]], 2, region]), true,
        'a bucket fill inside another that starts on its edge');
    assert.equal(await lifted([block(0, 5, 5, 0), 1, region], [block(2, 0, 7, 5), 2, region]), true,
        'bucket fills overlapping along aligned edges');
});

test('stacking follows a drawing that is moved or filled after it was measured', async () => {
    const depth = new FlatlandDepthManager();
    const card = await stroke('card', box(0, 5, 10, 15), 1);
    const line = await stroke('line', [[5, 2], [5, 4], [5, 9]], 2);
    const dot = await stroke('dot', [[3, 8]], 3);
    dot.mesh.position.z = 4.9;
    dot.mesh.position.x = 30;
    assert.deepEqual(stacking([card, line, dot], depth), ['dot', 'card', 'line']);
    line.mesh.position.x = 40;
    assert.deepEqual(stacking([card, line, dot], depth), ['line', 'dot', 'card']);
});

test('coplanar fills, ink and words keep one depth order for a moving 3D camera', async () => {
    const card = await stroke('card', box(0, 5, 10, 15), 1, { strokeFill: '#ffcc00' });
    const region = await stroke('fill', [[0, 0], [1, 0], [1, 1]], 2, { strokeRegion: true, strokeBreaks: [] });
    const fill = card.fillMesh.material, ink = card.mesh.material;
    for (const key of ['polygonOffsetFactor', 'polygonOffsetUnits']) {
        assert.ok(0 > fill[key] && fill[key] > ink[key] && ink[key] > TEXT_DEPTH[key], key);
        assert.equal(region.mesh.material[key], fill[key]);
    }
    assert.ok([fill, ink, region.mesh.material].every(material => material.polygonOffset));
});

test('a hidden drawing lifts nothing, and hiding or showing one updates the order', async () => {
    const depth = new FlatlandDepthManager();
    const card = await stroke('card', box(0, 5, 10, 15), 1, { strokeFill: '#ffcc00' });
    const line = await stroke('line', [[3, 2], [3, 9]], 2);
    const between = cube('cube', 3, 3);
    const layer = new THREE.Group();
    layer.add(card.mesh);
    const order = () => stacking([card, line, between], depth).filter(id => id !== 'card');
    assert.deepEqual(order(), ['cube', 'line']);
    card.mesh.visible = false;
    assert.deepEqual(order(), ['line', 'cube'], 'hidden after it was measured');
    card.mesh.visible = true;
    assert.deepEqual(order(), ['cube', 'line'], 'shown again');
    layer.visible = false;
    assert.deepEqual(order(), ['line', 'cube'], 'hidden through a parent');
});

test('drawing ranks start above everything loaded and ignore unusable values', () => {
    const ink = value => ({ type: 'core:stroke', data: { strokeOrder: value } });
    assert.equal(nextStrokeOrder([]), 1);
    assert.equal(nextStrokeOrder([ink(4), ink('9'), ink(-3), { type: 'core:cube', data: { strokeOrder: 50 } }]), 5);
    assert.equal(nextStrokeOrder([ink(4)], 7), 8, 'a stroke still being placed counts');
    assert.equal(nextStrokeOrder([ink(Number.MAX_SAFE_INTEGER)]), Number.MAX_SAFE_INTEGER);
    for (const bad of [undefined, null, 1.5, Infinity, '3']) assert.equal(strokeOrder(bad), 0);
});

function textWorld(t, { allowed = true, interaction = null, properties = {} } = {}) {
    const saved = globalThis.document;
    globalThis.document = { createElement: () => ({ getContext: () => ({
        measureText: text => ({ width: text.length * 60 }) }) }) };
    t.after(() => { globalThis.document = saved; });
    const component = { id: 'sign', type: 'text-sign', properties: {
        text: 'Cafe', fontSize: 200, width: 4, height: 2.58, color: '#ffcc00', ...properties } };
    const entity = { id: 'label', type: 'core:group', data: { name: 'Cafe', components: [component] } };
    const object = { userData: { entityId: 'label', componentId: 'sign' } };
    const history = [], notices = [], renames = [], opened = [];
    let revision = 1;
    const modules = {
        'core.entities': { api: { get: () => entity } },
        'core.ui': { api: { showNotification: message => notices.push(message) } },
        'core.components': { api: {
            getComponentRevision: () => revision,
            async setComponentProperties(_target, _id, updates, { expectedRevision }) {
                assert.equal(expectedRevision, revision++);
                Object.assign(component.properties, updates);
                return true;
            }
        } }
    };
    const interactions = Object.assign(Object.create(WorldInteractions.prototype), {
        grid: { modules: { get: id => modules[id] ?? null } },
        _getActiveEntity: id => id === 'label' ? entity : null,
        _canLocally: () => allowed, _getInteraction: () => interaction, textAt: () => null, _dispatchObjectInteraction() {},
        _isJointTransformTarget: () => false,
        _applyRename: (target, name) => { renames.push(name); target.data.name = name; },
        history: { runMutation: run => (interactions.pending = Promise.resolve(run())), push: entry => history.push(entry) },
        pointerTools: { openText: (...args) => { opened.push(args); return true; } }
    });
    const doubleClick = () => { const data = { entityId: 'label', object }; interactions._onEntityDoubleClick(data); return data; };
    return { interactions, component, entity, history, notices, renames, opened, doubleClick };
}

test('double-clicking canvas text edits its words as one undo step', async t => {
    const h = textWorld(t);
    const before = structuredClone(h.component.properties);
    assert.equal(h.doubleClick().handled, true);
    const [, properties, save] = h.opened[0];
    assert.equal(properties.text, 'Cafe');
    save('Corner cafe');
    await h.interactions.pending;
    assert.equal(h.component.properties.text, 'Corner cafe');
    assert.ok(h.component.properties.width > before.width, 'the sign grows with its words');
    assert.ok(Math.abs(h.component.properties.height - before.height) < 1e-9, 'the letters keep their size');
    assert.equal(h.entity.data.name, 'Corner cafe');
    assert.equal(h.history.length, 1);
    await h.history[0].undo();
    assert.deepEqual(h.component.properties, before);
    assert.equal(h.entity.data.name, 'Cafe');
    await h.history[0].redo();
    assert.equal(h.component.properties.text, 'Corner cafe');
});

test('a double-click on the invisible pick box still reaches the words under it', t => {
    const h = textWorld(t);
    const points = [];
    const sign = { entity: h.entity, component: h.component, object: {} };
    const press = target => {
        h.interactions.textAt = (...point) => { points.push(point); return target; };
        const data = { entityId: 'label', object: { userData: { entityId: 'label' } }, screenX: 12, screenY: 34 };
        h.interactions._onEntityDoubleClick(data);
        return data.handled;
    };
    assert.equal(press(sign), true);
    assert.equal(h.opened.length, 1);
    assert.equal(press(null), undefined, 'an empty object keeps the ordinary double-click');
    assert.equal(press({ ...sign, entity: { id: 'other' } }), undefined, 'another object in front is left alone');
    assert.equal(h.opened.length, 1);
    assert.deepEqual(points, [[12, 34], [12, 34], [12, 34]]);
});

test('text editing keeps hand-set names and sizes, and refuses stale or forbidden edits', async t => {
    const named = textWorld(t, { properties: { width: 9, height: 2 } });
    named.entity.data.name = 'Shop sign';
    named.doubleClick();
    named.opened[0][2]('Bar');
    await named.interactions.pending;
    assert.deepEqual([named.component.properties.width, named.component.properties.height], [9, 2]);
    assert.deepEqual(named.renames, []);

    const stale = textWorld(t);
    stale.doubleClick();
    stale.component.properties.text = 'Changed by a friend';
    stale.opened[0][2]('Mine');
    assert.equal(stale.component.properties.text, 'Changed by a friend');
    assert.equal(stale.notices.length, 1);

    const locked = textWorld(t, { allowed: false });
    assert.equal(locked.doubleClick().handled, undefined);
    assert.equal(locked.interactions.editText({ entity: locked.entity, component: locked.component, object: {} }), false);
    assert.equal(locked.opened.length, 0);

    const button = textWorld(t, { interaction: { activation: 'double-click' } });
    button.doubleClick();
    assert.equal(button.opened.length, 0, 'an authored double-click action wins');
});
