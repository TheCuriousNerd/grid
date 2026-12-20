// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { GroupEntity } from '../src/modules/core/entities/default/GroupEntity.js';

const MODULE_URL = '../src/modules/core/entities/default/GroupEntity.js';

async function spawn(EntityClass, data = {}, id = 'group-1') {
    const entity = Object.create(EntityClass.prototype);
    entity.id = id;
    entity.data = data;
    // The base Entity teardown looks the scene up to detach its mesh.
    entity.grid = { modules: { get: () => null } };
    entity.position = new THREE.Vector3();
    entity.rotation = new THREE.Euler();
    entity.scale = new THREE.Vector3(1, 1, 1);
    await entity.onCreate();
    return entity;
}

test('a group is a transform-only object carrying one invisible pick proxy', async () => {
    const group = await spawn(GroupEntity);

    assert.equal(group.mesh.type, 'Group', 'no geometry or material of its own');
    assert.ok(group.pickProxy, 'Grid picking traverses for meshes, so a bare Group is unselectable');
    assert.equal(group.pickProxy.material.visible, false);
    assert.equal(group.pickProxy.userData.entityId, 'group-1');
});

test('every group in the world shares one geometry and one material', async () => {
    const first = await spawn(GroupEntity, {}, 'a');
    const second = await spawn(GroupEntity, {}, 'b');

    // An unpacked model can contain hundreds of empties; a primitive would
    // allocate a geometry and a material per node.
    assert.equal(first.pickProxy.geometry, second.pickProxy.geometry);
    assert.equal(first.pickProxy.material, second.pickProxy.material);
});

test('the shared resources survive a module reload rather than accumulating', async () => {
    // core.entities carries live entities across its own hot reload, and a
    // reload re-evaluates this module. Module-scoped singletons would give each
    // reload generation its own pair while older entities kept the previous
    // pair alive — the opposite of sharing. A cache-busted import stands in for
    // that re-evaluation.
    const reloaded = await import(`${MODULE_URL}?reload=${1}`);
    const before = await spawn(GroupEntity, {}, 'before');
    const after = await spawn(reloaded.GroupEntity, {}, 'after');

    assert.notEqual(reloaded.GroupEntity, GroupEntity, 'the reload really is a fresh class');
    assert.equal(before.pickProxy.geometry, after.pickProxy.geometry);
    assert.equal(before.pickProxy.material, after.pickProxy.material);
});

test('a group can opt out of being pickable and back in', async () => {
    const group = await spawn(GroupEntity, { pickable: false });
    assert.equal(group.pickProxy, undefined);
    assert.equal(group.mesh.children.length, 0);

    group.setPickable(true);
    assert.ok(group.pickProxy);
    assert.equal(group.mesh.children.length, 1);

    group.setPickable(false);
    assert.equal(group.pickProxy, null);
    assert.equal(group.mesh.children.length, 0);
});

test('destroying a group releases its proxy without disposing shared resources', async () => {
    const group = await spawn(GroupEntity, {}, 'doomed');
    const survivor = await spawn(GroupEntity, {}, 'survivor');
    const geometry = group.pickProxy.geometry;

    group.onDestroy();
    assert.equal(group.pickProxy, null);

    // The geometry belongs to every group, so this one must not have disposed
    // it out from under the others.
    assert.equal(survivor.pickProxy.geometry, geometry);
    assert.ok(geometry.attributes.position, 'the shared geometry is still usable');
});


test('small bone anchor picking keeps shared resources and survives pickability toggles', async () => {
    const group = await spawn(GroupEntity, { pickSize: 0.04 });
    const ordinary = await spawn(GroupEntity);
    assert.equal(group.pickProxy.geometry, ordinary.pickProxy.geometry);
    assert.ok(Math.abs(group.pickProxy.scale.x - 0.2) < 1e-9);
    group.setPickable(false);
    group.setPickable(true);
    assert.ok(Math.abs(group.pickProxy.scale.x - 0.2) < 1e-9);
    const bad = await spawn(GroupEntity, { pickSize: -10 });
    assert.equal(bad.pickProxy.scale.x, 1);
});
