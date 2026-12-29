// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { readFile } from 'node:fs/promises';
import { inspectModuleMetadata } from '../src/core/ModuleVersion.js';
import { scanModuleSource } from '../src/core/ModuleScanner.js';
import { extractExternalManifestId, findUnsupportedModuleImport } from '../src/modules/core/ui/CyberdeckWindow.js';
import { computeObjectWalkCollider } from '../src/modules/core/components/builtins/ColliderWalkableComponent.js';
import { computeWalkCeilingY, computeWalkGroundY, resolveWalkHorizontalMovement } from '../src/modules/core/scene/index.js';
import { Entity, setEntityPersistenceTransform } from '../src/modules/core/entities/Entity.js';

const source = await readFile(new URL('../public/modules/building.js', import.meta.url), 'utf8');
// Evaluate from the single file's bytes, with no neighboring modules to resolve.
const originalWindow = globalThis.window;
globalThis.window = { THREE };
after(() => {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
});
const {
    buildingData, DESIGNS, FINISHES, kitOptions, PIECES, TURN, buildingMesh, disposeBuilding,
    buildingAnchor, planBuilding, slotTaken, replacementPose, replacementRecord,
    BuildingTool, createBuildingEntity, manifest
} = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const BuildingEntity = createBuildingEntity(Entity);

test('Cyberdeck recognizes the standalone module with no imports or scanner findings', () => {
    assert.equal(extractExternalManifestId(source), 'ext.building');
    assert.equal(findUnsupportedModuleImport(source), null);
    assert.deepEqual(scanModuleSource(source), []);
    const metadata = inspectModuleMetadata(source, { install: true });
    assert.equal(metadata.id, manifest.id);
    assert.equal(metadata.version, manifest.version);
    assert.deepEqual(metadata.dependencies, manifest.dependencies);
});

const v = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);
const grid = { modules: { get: () => null } };
const near = (actual, expected) => assert.ok(actual.distanceTo(expected) < 1e-6,
    actual.toArray() + ' should match ' + expected.toArray());
const anchor = (piece, center = v(), angle = 0) => ({ piece, ...PIECES[piece], center, angle });

test('each piece produces bounded geometry for every theme and material', () => {
    for (const piece in PIECES) for (const design in DESIGNS) for (const finish in FINISHES) {
        const root = buildingMesh({ piece, design, finish });
        const bounds = new THREE.Box3().setFromObject(root);
        assert.ok(root.children.length <= 4 && root.children.length > 0);
        assert.ok(!bounds.isEmpty() && bounds.getSize(v()).length() < 7);
        disposeBuilding(root);
    }
    assert.deepEqual(kitOptions(null), kitOptions({ piece: '__proto__', design: 'constructor', finish: ['wood'] }));
});

test('saved window retains the finish and recoloring preserves trim and translucent glass', async () => {
    const options = { piece: 'window', design: 'space', finish: 'carbon', color: '#c98042' };
    const record = buildingData(options, planBuilding(options, v()));
    const entity = new BuildingEntity('win', 'ext.building:piece', JSON.parse(JSON.stringify(record)), grid);
    await entity.onCreate();
    entity.applyStoredAppearance();
    const material = name => entity.mesh.getObjectByName(name).material;
    assert.equal(material('body').color.getHexString(), 'c98042');
    assert.equal(material('body').userData.swatch, 'carbon');
    const trim = material('trim').color.getHex();
    entity.data.color = '#11223380';
    entity.applyStoredAppearance();
    assert.equal(material('body').color.getHexString(), '112233');
    assert.equal(material('trim').color.getHex(), trim);
    assert.equal(material('glass').opacity, 0.33 * (128 / 255));
    const copy = buildingMesh(options);
    let disposed = 0;
    material('body').map.addEventListener('dispose', () => disposed++);
    entity.onDestroy();
    assert.equal(disposed, 0);
    disposeBuilding(copy);
    assert.equal(disposed, 1);
});

test('a window, wall and door fit all four foundation edges, extend, turn and stack', () => {
    const base = anchor('foundation');
    for (let i = 0; i < 4; i++) {
        const angle = i * TURN;
        const side = v(0, 0, 1).applyAxisAngle(v(0, 1), angle);
        const point = side.clone().multiplyScalar(1.3);
        const edge = planBuilding({ piece: 'window' }, point, base);
        near(edge.center, side.clone().multiplyScalar(1.5).setY(0.75));
        assert.equal(edge.rotation, angle);
        const target = anchor('window', edge.center, edge.rotation);
        assert.ok(slotTaken(planBuilding({ piece: 'door' }, point, base), [target]));
        const end = v(1, 0, 0).applyAxisAngle(v(0, 1), angle);
        const hit = edge.center.clone().add(end);
        const straight = planBuilding({ piece: 'wall' }, hit, target);
        near(straight.center, hit.clone().addScaledVector(end, 2));
        const corner = planBuilding({ piece: 'door', turns: 1 }, hit, target);
        near(corner.position, hit.clone().addScaledVector(end, 0.5));
        const above = planBuilding({ piece: 'window' }, hit.setY(3.7), target);
        near(above.center, edge.center.clone().setY(3.75));
    }
});

test('decks, corners, roof ridges, ground, free placement and elevated supports match', () => {
    const grass = anchor('grass');
    near(planBuilding({ piece: 'road' }, v(-1), grass).position, v(-3));
    const pillar = planBuilding({ piece: 'pillar' }, v(-1, 0, -1), grass);
    near(pillar.position, v(-1.5, 0.05, -1.5));
    const floor = planBuilding({ piece: 'floor' }, v(-1.4, 2, -1.4), anchor('pillar', pillar.position));
    near(floor.position, v(0, 3.05));
    const deck = anchor('floor', floor.position);
    near(planBuilding({ piece: 'floor' }, v(1), deck).position, v(3, 3.05));
    near(planBuilding({ piece: 'ceiling' }, v(1), deck).position, v(0, 6.05));
    const roof = planBuilding({ piece: 'roof' }, v(), deck);
    const other = planBuilding({ piece: 'roof', turns: 2 }, v(0, 7, -1), anchor('roof', roof.position));
    const ridge = pose => v(0, 1.5, -1.5).applyAxisAngle(v(0, 1), pose.rotation).add(pose.position);
    near(ridge(roof), ridge(other));
    const end = planBuilding({ piece: 'gable' }, v(1, 0, 0), deck);
    const reversed = planBuilding({ piece: 'gable', turns: 2 }, v(1, 0, 0), deck);
    near(end.position, reversed.position);
    assert.equal(reversed.rotation - end.rotation, Math.PI);
    const porch = planBuilding({ piece: 'porch' }, v(1, 0, 0), anchor('foundation'));
    near(porch.position, v(3, 0, 0));
    assert.equal(porch.rotation, TURN);
    const landing = planBuilding({ piece: 'floor' }, v(0), anchor('stairs', v(), TURN));
    near(landing.position, v(-3, 3, 0));
    near(planBuilding({ piece: 'tree', snap: false }, v(1.2, 2, 3.4)).position, v(1.2, 2, 3.4));
});

test('pitch joins rise, fall and widen in the original tile frame at any heading', () => {
    for (const piece of ['roof', 'slope']) for (const angle of [0, TURN, Math.PI, 3 * TURN, TURN / 2, TURN / 18]) {
        const tile = anchor(piece, v(7, 4, -2), angle);
        const local = (x, y, z) => v(x, y, z).applyAxisAngle(v(0, 1), angle).add(tile.center);
        const high = planBuilding({ piece }, local(0, 1.4, -1.3), tile);
        const low = planBuilding({ piece }, local(0, 0.1, 1.3), tile);
        near(high.center, local(0, 1.5, -3));
        near(low.center, local(0, -1.5, 3));
        assert.ok(Math.abs(high.rotation - angle) < 1e-6);
        for (const side of [-1, 1]) {
            const beside = planBuilding({ piece }, local(side * 1.45, 0.7, 0), tile);
            near(beside.center, local(side * 3, 0, 0));
            assert.ok(Math.abs(beside.rotation - angle) < 1e-6);
        }
        const next = anchor(piece, high.center, high.rotation);
        near(planBuilding({ piece, align: 'uphill', turns: 2 }, next.center, next).center, local(0, 3, -6));
        near(planBuilding({ piece, align: 'downhill' }, next.center, next).center, tile.center);
        const ridge = planBuilding({ piece, align: 'ridge' }, local(1.4, 0, 0), tile);
        near(ridge.center, local(0, 0, -3));
        assert.ok(Math.abs(Math.cos(ridge.rotation - angle) + 1) < 1e-6);
        const free = local(0.2, 0.6, 0.7);
        near(planBuilding({ piece, snap: false, align: 'uphill' }, free, tile).center, free);
    }
});

test('a freshly spawned roof can be picked immediately and its high cut meets the next low cut', async () => {
    const first = anchor('roof', v(18, 3, -6), TURN / 2);
    const tile = new BuildingEntity('first', 'ext.building:piece', buildingData({ piece: 'roof' },
        { position: first.center, rotation: first.angle }), grid);
    await tile.onCreate();
    const from = v(0.2, 4, -1.3).applyAxisAngle(v(0, 1), first.angle).add(first.center);
    const [hit] = new THREE.Raycaster(from, v(0, -1)).intersectObject(tile.mesh);
    assert.ok(hit);
    const pose = planBuilding({ piece: 'roof' }, hit.point, buildingAnchor(tile));
    const next = new BuildingEntity('second', tile.type, buildingData({ piece: 'roof' }, pose), grid);
    await next.onCreate();
    for (const part of ['body', 'trim']) {
        const cut = (entity, z) => {
            const mesh = entity.mesh.getObjectByName(part);
            const p = mesh.geometry.attributes.position;
            const points = [];
            for (let i = 0; i < p.count; i++) if (p.getZ(i) === z) {
                points.push(v().fromBufferAttribute(p, i).applyMatrix4(mesh.matrixWorld));
            }
            return points;
        };
        const upper = cut(tile, -1.5), lower = cut(next, 1.5);
        assert.ok(upper.length && lower.length);
        for (const p of upper) assert.ok(lower.some(q => p.distanceTo(q) < 1e-6));
    }
    tile.onDestroy();
    next.onDestroy();
});

test('all roofing pairs follow the same pointer in a rotated tile frame', () => {
    const pieces = ['flat', 'ceiling', 'roof', 'slope', 'gable', 'infill'];
    const origin = v(-8, 4, 9);
    for (const base of pieces) for (const piece of pieces) {
        for (const point of [v(0.3, 0.1, -0.2), v(1.4, 1, -0.1), v(-1.3, 0.1, 0.1),
            v(0.1, 1.45, -1.4), v(0.2, 0.1, 1.45)]) {
            const expected = planBuilding({ piece }, point, anchor(base));
            assert.ok(expected.guide?.label, piece + ' on ' + base);
            for (const yaw of [TURN, Math.PI, 3 * TURN, TURN / 2, -TURN / 18]) {
                const world = p => p.clone().applyAxisAngle(v(0, 1), yaw).add(origin);
                const pose = planBuilding({ piece }, world(point), anchor(base, origin, yaw));
                near(pose.center, world(expected.center));
                near(pose.guide.center, world(expected.guide.center));
                assert.ok(Math.abs(Math.cos(pose.rotation - expected.rotation - yaw) - 1) < 1e-6);
                assert.ok(Math.abs(pose.guide.plane - expected.guide.plane - origin.y) < 1e-6);
                assert.ok(slotTaken(pose, [anchor(piece, pose.center, pose.rotation)]));
                near(planBuilding({ piece, snap: false }, world(point), anchor(base, origin, yaw)).center,
                    world(point).setY(origin.y + point.y - (PIECES[piece].bottom ?? 0)));
            }
        }
    }
});

test('flat roofs meet the actual upper and lower cuts, even with the pointer near a corner', () => {
    const target = anchor('roof', v(0, 3));
    const roof = buildingMesh({ piece: 'roof' });
    const flat = buildingMesh({ piece: 'flat' });
    const cut = (mesh, pose, z) => {
        const p = mesh.getObjectByName('body').geometry.attributes.position;
        const bounds = new THREE.Box3();
        for (let i = 0; i < p.count; i++) if (p.getZ(i) === z) {
            bounds.expandByPoint(v().fromBufferAttribute(p, i).add(pose.center));
        }
        return bounds;
    };
    for (const dir of [-1, 1]) {
        const point = v(1.47, 4, dir * 0.5);
        const pose = planBuilding({ piece: 'flat' }, point, target);
        near(pose.center, v(0, dir < 0 ? 4.5 : 3, dir * 3));
        const a = cut(roof, target, dir * 1.5), b = cut(flat, pose, -dir * 1.5);
        near(a.min, b.min);
        near(a.max, b.max);
        near(pose.guide.center, v(0, a.max.y, dir * 1.5));
        const lock = dir < 0 ? 'bottom' : 'top';
        near(planBuilding({ piece: 'flat', align: lock }, point, target).center, v(0, dir < 0 ? 3 : 4.5, -dir * 3));
        // The same joint can be constructed from the flat side, in reverse.
        const hit = pose.center.clone().add(v(0, 0.16, -dir * (dir < 0 ? 1.4 : 0.8)));
        const pitch = planBuilding({ piece: 'roof' }, hit, anchor('flat', pose.center));
        near(pitch.center, target.center);
        assert.ok(Math.cos(pitch.rotation) > 0.99999);
    }
    disposeBuilding(flat);
    disposeBuilding(roof);
});

test('both gables meet the pitch from eave to ridge, and a gable can anchor the roof in return', () => {
    const gable = buildingMesh({ piece: 'gable' });
    const positions = gable.getObjectByName('body').geometry.attributes.position;
    for (const base of ['roof', 'slope']) for (const yaw of [0, TURN, TURN / 2, Math.PI, 3 * TURN]) {
        const roof = anchor(base, v(3, 6, -4), yaw);
        const fromRoof = (x, y, z) => v(x, y, z).applyAxisAngle(v(0, 1), yaw).add(roof.center);
        for (const side of [-1, 1]) {
            const hit = fromRoof(side * 0.4, 1.4, -1.3);
            const end = planBuilding({ piece: 'gable', turns: 0.5 }, hit, roof);
            const fromEnd = (x, y, z) => v(x, y, z).applyAxisAngle(v(0, 1), end.rotation).add(end.center);
            near(end.center, fromRoof(side * 1.5, 0, 0));
            near(end.guide.center, fromRoof(side * 1.5, 0.75, 0));
            near(fromEnd(-1.5, 0, 0), fromRoof(side * 1.5, 0, 1.5));
            near(fromEnd(1.5, 1.5, 0), fromRoof(side * 1.5, 1.5, -1.5));
            for (let i = 0; i < positions.count; i++) {
                const p = v().fromBufferAttribute(positions, i).applyAxisAngle(v(0, 1), end.rotation)
                    .add(end.center).sub(roof.center).applyAxisAngle(v(0, 1), -yaw);
                assert.ok(p.y <= (1.5 - p.z) / 2 + 1e-6);
            }
            const back = planBuilding({ piece: base }, fromEnd(0, 0.5, -side * 0.1),
                anchor('gable', end.center, end.rotation));
            near(back.center, roof.center);
            assert.ok(Math.abs(Math.cos(back.rotation - yaw) - 1) < 1e-6);
            near(planBuilding({ piece: 'gable', align: side > 0 ? 'left' : 'right' }, hit, roof).center,
                fromRoof(-side * 1.5, 0, 0));
            const mate = planBuilding({ piece: 'gable' }, fromEnd(1.3, 1, 0.1),
                anchor('gable', end.center, end.rotation));
            near(mate.center, fromRoof(side * 1.5, 0, -3));
            near(v(1.5, 1.5, 0).applyAxisAngle(v(0, 1), mate.rotation).add(mate.center), fromEnd(1.5, 1.5, 0));
        }
    }
    disposeBuilding(gable);
});

test('ceilings line tile centres, extend at the edges and share wall tops with roofs', () => {
    for (const [piece, base] of [['slope', 'roof'], ['ceiling', 'flat'], ['roof', 'slope'], ['flat', 'ceiling']]) {
        const tile = anchor(base, v(0, 3));
        near(planBuilding({ piece }, v(0.2, 3.6, 0.1), tile).center, tile.center);
        near(planBuilding({ piece }, v(1.4, 3.6, 0.1), tile).center, v(3, 3));
    }
    near(planBuilding({ piece: 'ceiling' }, v(0, 4), anchor('roof', v(0, 3))).center, v(0, 3));
    for (const piece of ['flat', 'roof', 'slope', 'ceiling']) for (const side of [-1, 1]) {
        const pose = planBuilding({ piece }, v(0, 2.9, side * 0.1), anchor('wall'), v(0, 0, side));
        near(pose.center, v(0, 3, side * 1.5));
        near(pose.guide.center, v(0, 3));
        near(v(0, 0, 1.5).applyAxisAngle(v(0, 1), pose.rotation).add(pose.center), v(0, 3));
    }
});

test('infill closes the same opening from a flat edge or either of the neighbouring half gables', () => {
    const top = anchor('flat', v(0, 4.5, -3));
    const nearPitch = anchor('roof', v(0, 3, 0));
    const farPitch = anchor('roof', v(0, 3, -6), Math.PI);
    for (const side of [-1, 1]) {
        const middle = planBuilding({ piece: 'infill' }, v(1.3 * side, 4.66, -3), top);
        near(middle.center, v(1.5 * side, 3, -3));
        const infill = anchor('infill', middle.position, middle.rotation);
        for (const tile of [nearPitch, farPitch]) {
            const end = planBuilding({ piece: 'gable' }, v(side, 4, tile.center.z), tile);
            const gable = anchor('gable', end.position, end.rotation);
            const hit = end.center.clone().lerp(middle.center, 0.4);
            const next = planBuilding({ piece: 'infill' }, hit, gable);
            near(next.center, middle.center);
            assert.ok(slotTaken(next, [infill]));
            const reverse = planBuilding({ piece: 'gable' }, middle.center.clone().lerp(end.center, 0.4), infill);
            near(reverse.center, end.center);
            assert.ok(Math.cos(reverse.rotation - end.rotation) > 0.99999);
        }
        const mesh = buildingMesh({ piece: 'infill' });
        mesh.position.copy(middle.position);
        mesh.rotation.y = middle.rotation;
        const bounds = new THREE.Box3().setFromObject(mesh);
        assert.equal(bounds.min.y, 3);
        assert.equal(bounds.max.y, top.center.y);
        assert.ok(Math.abs(bounds.min.z + 4.5) < 1e-6 && Math.abs(bounds.max.z + 1.5) < 1e-6);
        disposeBuilding(mesh);
    }
});

test('the moving door collider clears the opening and snapping keeps the authored hinge', async () => {
    const options = { piece: 'door' };
    const pose = planBuilding(options, v(0, 0, 1.4));
    const data = buildingData(options, pose);
    const [box, swing, trigger] = data.components;
    assert.equal(trigger.properties.actions[0].target.componentId, swing.id);
    assert.equal(trigger.properties.actions[0].actionName, 'toggle');
    const door = new BuildingEntity('door', 'core:building', data, grid);
    await door.onCreate();
    const passage = () => resolveWalkHorizontalMovement({
        previous: v(0, 0, 1), desired: v(0, 0, 2), feetY: 0
    }, [computeObjectWalkCollider(door, box)]);
    assert.ok(passage().blockedZ);
    setEntityPersistenceTransform(door, swing, data);
    door.rotation.y += THREE.MathUtils.degToRad(swing.properties.rotationY);
    door.mesh.rotation.copy(door.rotation);
    assert.ok(!passage().blockedZ);
    near(buildingAnchor(door).center, pose.center);
    door.onDestroy();
});

for (const piece of ['stairs', 'floating', 'folded']) {
    test('Walk can ascend each tread of ' + piece + ' and reach its landing', () => {
        const data = buildingData({ piece }, planBuilding({ piece }, v()));
        const colliders = data.components.map(c => computeObjectWalkCollider(data, c));
        let feetY = 0;
        for (let i = 0; i < 70; i++) {
            const z = 2 - i * 0.05;
            const next = resolveWalkHorizontalMovement({ previous: v(0, 0, z), desired: v(0, 0, z - 0.05), feetY }, colliders);
            assert.equal(next.blockedZ, false, 'blocked at ' + z);
            feetY = computeWalkGroundY(colliders, 0, next.z, feetY + 0.45);
        }
        assert.equal(feetY, 3);
        const landing = planBuilding({ piece: 'floor' }, v(0, 3, -1.4), anchor(piece));
        near(landing.center, v(0, 3, -3));
        assert.equal(landing.guide.align, 'top');
        const low = planBuilding({ piece: 'floor' }, v(1.4, 0.2), anchor(piece, v(), TURN));
        near(low.center, v(3, 0, 0));
        assert.equal(low.guide.align, 'bottom');
        const cross = z => resolveWalkHorizontalMovement({
            previous: v(-2, 0, z), desired: v(2, 0, z), feetY: 0
        }, colliders);
        assert.equal(cross(-1.1).blockedX, piece === 'stairs');
        if (piece !== 'stairs') {
            assert.equal(cross(-1.1).x, 2);
            assert.equal(computeWalkGroundY(colliders, 0, -1.1, 0.45), 0);
            const overhead = computeWalkCeilingY(colliders, 0, -1.1, 1.7, 3.1);
            assert.ok(overhead > 1.7 && overhead < 3);
            assert.equal(cross(0.5).blockedX, true, 'low treads still block walking through the flight');
        }
    });
}

test('aiming at a side follows the upper or lower edge on all four sides', () => {
    const block = anchor('block', v(3, 6, -3));
    for (let i = 0; i < 4; i++) {
        const normal = v(0, 0, 1).applyAxisAngle(v(0, 1), i * TURN);
        for (const piece of ['foundation', 'floor', 'ceiling', 'block', 'floating', 'folded', 'railing', 'pillar', 'flat']) {
            const high = block.center.clone().addScaledVector(normal, 1.5).setY(8.7);
            const low = high.clone().setY(6.2);
            const top = planBuilding({ piece }, high, block, normal);
            const bottom = planBuilding({ piece }, low, block, normal);
            assert.equal(top.guide.align, 'top');
            assert.equal(top.center.y + PIECES[piece].height, 9);
            assert.equal(bottom.guide.align, 'bottom');
            assert.equal(bottom.center.y + (PIECES[piece].bottom ?? 0), 6);
            if (PIECES[piece].flight) {
                assert.equal(top.rotation, i * TURN);
                assert.equal(bottom.rotation, (i + 2) % 4 * TURN);
                near(top.center, block.center.clone().addScaledVector(normal, 3));
            }
        }
    }
});

test('face stacking, side overrides and deck thickness use physical contact planes', () => {
    const block = anchor('block', v(0, 3));
    const up = v(0, 1);
    const above = planBuilding({ piece: 'floor' }, v(0, 6), block, up);
    near(above.center, v(0, 6.14));
    assert.equal(above.guide.align, 'above');
    const below = planBuilding({ piece: 'foundation' }, v(0, 3), block, up.clone().negate());
    near(below.center, v(0, 2.25));
    assert.equal(below.guide.align, 'below');
    const side = v(1.5, 3.2);
    const fit = align => planBuilding({ piece: 'foundation', align }, side, block, v(1));
    near(fit('above').center, v(0, 6));
    near(fit('below').center, v(0, 2.25));
    near(fit('top').center, v(3, 5.25));
    near(fit('bottom').center, v(3, 3));
    const deck = anchor('floor', v(0, 3));
    near(planBuilding({ piece: 'block', align: 'below' }, v(), deck).center, v(0, -0.14));
    near(planBuilding({ piece: 'block' }, v(0, 3, 1.41), deck, up).center, v(0, 0, 3));
});

test('ordinary resized cubes snap by their rotated bounds, ignoring tilted or hidden targets', () => {
    const cube = { type: 'core:cube', mesh: { visible: true }, position: v(0, 4, 0),
        rotation: new THREE.Euler(0, TURN, 0), scale: v(6, 2, 4) };
    const target = buildingAnchor(cube);
    const high = planBuilding({ piece: 'foundation' }, v(2, 4.9, 2.9), target, v(1));
    near(high.center, v(3.5, 4.25));
    const low = planBuilding({ piece: 'foundation' }, v(0, 3.1, -3), target, v(0, 0, -1));
    near(low.center, v(0, 3, -4.5));
    near(planBuilding({ piece: 'block', align: 'below' }, v(), target).center, v());
    cube.rotation.x = Math.PI / 3;
    assert.equal(buildingAnchor(cube), null);
    cube.rotation.x = 0;
    cube.mesh.visible = false;
    assert.equal(buildingAnchor(cube), null);
});

test('half pieces leave the diagonal open in the mesh and walk boxes and pair without overlapping', () => {
    for (const piece of ['halfFloor', 'halfWall', 'upperWall']) {
        const floor = piece === 'halfFloor';
        const mesh = buildingMesh({ piece });
        mesh.updateMatrixWorld();
        const boxes = buildingData({ piece }, planBuilding({ piece }, v())).components.map(c => c.properties);
        for (const x of [-1, 1]) {
            const ray = floor ? new THREE.Raycaster(v(x, 4), v(0, -1))
                : new THREE.Raycaster(v(x, 1.5, 4), v(0, 0, -1));
            const inside = piece === 'upperWall' ? x > 0 : x < 0;
            assert.equal(ray.intersectObject(mesh).length > 0, inside);
            assert.equal(boxes.some(b => Math.abs(b.offsetX - x) < b.sizeX / 2 && (floor
                ? Math.abs(b.offsetZ) < b.sizeZ / 2 : Math.abs(b.offsetY - 1.5) < b.sizeY / 2)), inside);
        }
        disposeBuilding(mesh);
        const other = floor ? piece : piece === 'halfWall' ? 'upperWall' : 'halfWall';
        const first = anchor(piece, v(3, 2, 1), TURN / 2);
        const pair = planBuilding({ piece: other }, v(3, 2, 1), first);
        near(pair.center, first.center);
        assert.ok(Math.abs(pair.rotation - first.angle - (floor ? Math.PI : 0)) < 1e-6);
        assert.equal(slotTaken(pair, [first]), false);
        assert.equal(slotTaken(pair, [first, anchor(other, pair.center, pair.rotation)]), true);
    }
});

test('rotated blocks keep local snap axes and a diagonal panel extends from its shared corner', () => {
    for (const angle of [TURN / 2, TURN / 18]) {
        const base = anchor('block', v(3, 2, 1), angle);
        const normal = v(0, 0, 1).applyAxisAngle(v(0, 1), angle);
        const hit = base.center.clone().addScaledVector(normal, 1.5).setY(4.9);
        const fit = planBuilding({ piece: 'foundation' }, hit, base, normal);
        near(fit.center, base.center.clone().addScaledVector(normal, 3).setY(4.25));
        assert.ok(Math.abs(fit.rotation - angle) < 1e-6);
        assert.equal(fit.guide.angle, angle);
    }
    const wall = planBuilding({ piece: 'wall', turns: 0.5 }, v(1, 1), anchor('wall'));
    near(wall.center, v(1.5 + 1.5 / Math.SQRT2, 0, -1.5 / Math.SQRT2));
});

test('replacement preserves the object, custom components and rotated hinge while rejecting other shapes', () => {
    const target = anchor('window', v(2, 3, 4), TURN / 2);
    const data = buildingData({ piece: 'window' }, replacementPose('window', target));
    const extra = { type: 'example', id: 'custom' };
    data.components.push(extra);
    data.name = 'North entry';
    const source = { type: 'ext.building:piece', id: 'house', data };
    assert.equal(replacementPose('floor', target), null);
    assert.equal(replacementPose('wall', anchor('halfWall')), null);
    const pose = replacementPose('door', target);
    const door = replacementRecord(source, { piece: 'door' }, pose);
    assert.equal(door.data.id, source.id);
    assert.equal(door.data.name, data.name);
    assert.equal(door.data.components[0].id, data.components[0].id);
    assert.equal(door.data.components[2].properties.actions[0].target.componentId, door.data.components[1].id);
    near(pose.position, target.center.clone().sub(v(1.5, 0, 0).applyAxisAngle(v(0, 1), target.angle)));
    const wall = replacementRecord({ ...door, id: source.id }, { piece: 'wall' },
        replacementPose('wall', anchor('door', target.center, target.angle)));
    assert.equal(wall.data.components.length, 2);
    assert.deepEqual(wall.data.components[1], extra);
    near(v().copy(wall.data.position), target.center);
});

test('free placement hits a resized piece and the wheel is scoped to active placement on the canvas', async () => {
    const canvas = {}, listeners = {}, pointerTools = { assigned: {}, choose(key, value) { this.assigned[key] = value; } };
    const scene = { renderer: { domElement: canvas }, scene: new THREE.Scene(), api: { getGridFloorBounds: () => null } };
    const entity = new BuildingEntity('base', 'ext.building:piece', { building: { piece: 'block' }, scale: v(1, 2, 1),
        color: '#11223380' }, grid);
    await entity.onCreate();
    entity.mesh.updateMatrixWorld();
    const edits = [];
    const ui = { worldInteractions: { pointerTools, _canLocally: () => true, _editGestureActive: () => false,
        _mouseRay: () => new THREE.Ray(v(0.4, 10, -0.7), v(0, -1)) },
        api: { registerWindowKind() {}, registerPointerTool: () => () => {},
            setEntityPresentation: (...args) => edits.push(args) } };
    const modules = { 'core.scene': scene, 'core.ui': ui, 'core.spaces': { api: { getActiveEntityIds: () => ['base'] } },
        'core.entities': { api: { get: () => entity } } };
    const tool = new BuildingTool({ moduleId: manifest.id, modules: { get: id => modules[id], on() {} } },
        { signal: new AbortController().signal, use() {}, addDOMListener(_, event, handler) { listeners[event] = handler; } });
    const view = { report() {}, refresh() {} };
    let swallowed = 0;
    const wheel = (target, deltaY, shiftKey = false) => listeners.wheel({ target, deltaY, shiftKey,
        preventDefault() { swallowed++; }, stopImmediatePropagation() {} });
    tool.start(view, { piece: 'floor', snap: false, auto: false, level: 0 });
    wheel({}, 100);
    wheel(canvas, 100);
    const pose = tool.aim(0, 0);
    near(pose.center, v(0.4, 6.14, -0.7));
    assert.equal(pose.rotation, TURN / 2);
    wheel(canvas, -100, true);
    assert.equal(Math.round(tool.turns * 90), 40);
    tool.start(view, { piece: 'floor', mode: 'paint', color: '#445566' });
    wheel(canvas, 100);
    await tool.place(0, 0);
    assert.deepEqual(edits, [['base', { color: '#445566', opacity: 128 / 255 }]]);
    tool.destroy();
    wheel(canvas, 100);
    assert.equal(swallowed, 2);
    assert.equal(scene.scene.children.length, 0);
    entity.onDestroy();
});

test('builder respects finite floors and cancels the preview and pending spawn on layer change', async () => {
    const listeners = new Map();
    const scene = { scene: new THREE.Scene(), api: { getGridFloorBounds: () => ({ size: 8 }) } };
    let guard, x = 12;
    const pointerTools = {
        assigned: { left: 'other:tool' }, view: 'spatial',
        choose(key, id) { this.assigned[key] = id; }
    };
    const ui = { worldInteractions: {
        pointerTools,
        _canLocally: () => true, _editGestureActive: () => false, _activeEntityIds: () => [],
        _mouseRay: () => new THREE.Ray(v(x, 3, 0), v(0, -1, 0))
    }, api: {
        registerWindowKind: () => () => {},
        registerPointerTool: () => () => { delete pointerTools.assigned.left; },
        spawnEntityFromData: async (type, data, label, options) => {
            assert.equal(type, 'ext.building:piece');
            assert.equal(options.placement, false);
            guard = options.isCurrent;
        }
    } };
    const modules = { 'core.scene': scene, 'core.ui': ui };
    const tool = new BuildingTool({ moduleId: manifest.id,
        modules: { get: id => modules[id], on: (event, fn) => listeners.set(event, fn) }
    }, { signal: new AbortController().signal, use() {}, addDOMListener() {} });
    tool.start({ report() {}, refresh() {} }, { piece: 'block', level: 0 });
    assert.equal(pointerTools.assigned.left, 'ext.building:place');
    assert.equal(tool.aim(0, 0), null);
    x = 1;
    const placement = tool.place(0, 0);
    assert.ok(guard());
    listeners.get('layer:changed')();
    assert.ok(!guard());
    await placement;
    assert.equal(scene.scene.children.length, 0);
    assert.equal(pointerTools.assigned.left, 'other:tool');
    tool.destroy();
});
