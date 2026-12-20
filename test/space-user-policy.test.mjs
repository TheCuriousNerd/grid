// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { getSpaceUserRestriction, getSpaceEmoteRestrictions, getSpaceUserMovementSettings } from '../src/modules/core/spaces/SpaceUserPolicy.js';
import PermissionsModule from '../src/modules/core/permissions/index.js';
import { PermissionManager } from '../src/modules/core/permissions/PermissionManager.js';
import { WorldInteractions } from '../src/modules/core/ui/WorldInteractions.js';
import { ObjectsMenu } from '../src/modules/core/ui/ObjectsMenu.js';
import { TransformGestureManager } from '../src/modules/core/ui/TransformGestureManager.js';
import { InventoryManager } from '../src/modules/core/inventory/InventoryManager.js';
import { FileManager } from '../src/modules/core/files/FileManager.js';

function harness(properties = {}) {
    const state = { layer: 2, level: 2, componentState: 'loaded',
        context: { type: 'personal', owner: 'owner', targetLayer: 2 } };
    const component = { type: 'space-users', enabled: true, properties };
    const components = new Map([[2, [component]]]);
    const notifications = [], reads = [];
    const modules = new Map();
    const grid = { modules: { get: id => modules.get(id),
        getState: id => id === 'core.components' ? state.componentState : 'loaded', emit() {} } };
    const permissions = new PermissionManager(grid);
    permissions.getLevel = () => state.level;
    modules.set('core.users', { api: { getCurrentUser: () => ({ publicKey: 'user' }) } });
    modules.set('core.spaces', { api: {
        getActiveLayer: () => state.layer,
        getContext: () => state.context,
        getSpaceComponents: layer => { reads.push(layer); return components.get(layer) || []; }
    } });
    modules.set('core.permissions', { api: {
        can: (action, options) => permissions.canUser('user', action, options),
        getLevel: () => state.level
    } });
    modules.set('core.ui', { api: { showNotification: text => notifications.push(text) } });
    return { grid, state, component, components, modules, permissions, notifications, reads };
}

test('Users placement switches default to allowed and file-only blocks leave other objects available', () => {
    const h = harness();
    for (const type of ['core:file', 'core:directory', 'core:cube']) {
        assert.equal(h.permissions.canUser('visitor', 'entity:spawn', { layerId: 2, entityType: type }), true);
    }
    h.component.properties.blockFilePlacement = true;
    for (const type of ['core:file', 'core:directory']) {
        assert.equal(h.permissions.canUser('visitor', 'entity:spawn', { layerId: 2, entityType: type }), false);
    }
    assert.equal(h.permissions.canUser('visitor', 'entity:spawn', { layerId: 2, entityType: 'core:cube' }), true);
    h.component.properties.blockObjectSpawning = true;
    assert.equal(h.permissions.canUser('visitor', 'entity:spawn', { layerId: 2 }), false);
    assert.equal(h.permissions.canUser('visitor', 'entity:duplicate', { layerId: 2 }), false);
    assert.equal(h.permissions.canUser('visitor', 'entity:modify', { layerId: 2 }), true);
});

test('custom and built-in emote restrictions are independent, active-space only, and apply to every role', () => {
    const h = harness();
    assert.deepEqual(getSpaceEmoteRestrictions(h.grid), { custom: null, builtin: null });
    h.component.properties.blockCustomAnimations = true;
    for (const level of [0, 1, 2, 3, 4]) {
        h.state.level = level;
        assert.match(getSpaceEmoteRestrictions(h.grid).custom, /Custom animations are blocked/);
        assert.equal(getSpaceEmoteRestrictions(h.grid).builtin, null);
    }
    h.component.properties.blockCustomAnimations = false;
    h.component.properties.blockBuiltinEmotes = true;
    assert.equal(getSpaceEmoteRestrictions(h.grid).custom, null);
    assert.match(getSpaceEmoteRestrictions(h.grid).builtin, /Built-in emotes are blocked/);
    h.component.properties.blockCustomAnimations = true;
    assert.ok(Object.values(getSpaceEmoteRestrictions(h.grid)).every(Boolean));
    h.state.layer = 3;
    assert.deepEqual(getSpaceEmoteRestrictions(h.grid), { custom: null, builtin: null });
    h.state.layer = -2;
    h.state.context = { type: 'visiting', owner: 'remote-owner', targetLayer: 2 };
    h.components.set(-2, [h.component]); h.components.set(2, []);
    assert.ok(Object.values(getSpaceEmoteRestrictions(h.grid)).every(Boolean), 'visitor policy uses the runtime layer');
    h.component.enabled = false;
    assert.deepEqual(getSpaceEmoteRestrictions(h.grid), { custom: null, builtin: null });
    h.component.enabled = true;
    for (const state of ['disabled', 'unloading', 'error']) {
        h.state.componentState = state;
        assert.deepEqual(getSpaceEmoteRestrictions(h.grid), { custom: null, builtin: null });
    }
    h.state.componentState = 'loaded';
    h.modules.set('core.spaces', { api: { getActiveLayer: () => 4, getSpaceComponents: () => [] } });
    assert.deepEqual(getSpaceEmoteRestrictions(h.grid), { custom: null, builtin: null }, 'module replacement is resolved live');
});

test('owner/admin exemption is optional and never elevates an ordinary viewer', () => {
    const h = harness({ blockFilePlacement: true, blockObjectSpawning: true, blockObjectSelection: true });
    for (const level of [3, 4]) {
        h.state.level = level;
        assert.equal(getSpaceUserRestriction(h.grid, 'entity:select'), null);
        assert.equal(h.permissions.canUser('admin', 'entity:spawn', { layerId: 2 }), true);
        h.component.properties.exemptInteractionAdmins = false;
        assert.ok(getSpaceUserRestriction(h.grid, 'entity:select'));
        assert.equal(h.permissions.canUser('admin', 'entity:spawn', { layerId: 2 }), false);
        assert.equal(h.permissions.canUser('admin', 'space:modify', { layerId: 2 }), true);
        delete h.component.properties.exemptInteractionAdmins;
    }
    h.state.level = 1;
    h.component.enabled = false;
    assert.equal(h.permissions.canUser('viewer', 'entity:spawn', { layerId: 2 }), false);
});

test('active policy follows layer changes and component lifecycle without overlay leakage or stale modules', () => {
    const h = harness({ blockObjectSpawning: true });
    assert.ok(getSpaceUserRestriction(h.grid, 'entity:spawn'));
    h.state.layer = 3;
    assert.equal(getSpaceUserRestriction(h.grid, 'entity:spawn'), null);
    h.state.layer = 2;
    h.component.enabled = false;
    assert.equal(getSpaceUserRestriction(h.grid, 'entity:spawn'), null);
    h.component.enabled = true;
    for (const state of ['disabled', 'unloading', 'error']) {
        h.state.componentState = state;
        assert.equal(getSpaceUserRestriction(h.grid, 'entity:spawn'), null);
    }
    h.state.componentState = 'loaded';
    assert.ok(getSpaceUserRestriction(h.grid, 'entity:spawn'));
    h.modules.set('core.spaces', { api: { getActiveLayer: () => 4, getSpaceComponents: () => [] } });
    assert.equal(getSpaceUserRestriction(h.grid, 'entity:spawn'), null);
});

test('visitors use the remote grant with policy from the active runtime layer, not a same-numbered local layer', () => {
    const h = harness({ blockFilePlacement: true });
    h.state.layer = -2;
    h.state.context = { type: 'visiting', owner: 'remote-owner', targetLayer: 2 };
    h.components.set(-2, [h.component]);
    h.components.set(2, []);
    const module = { ...PermissionsModule, grid: h.grid, manager: h.permissions,
        remotePermissions: new Map(), remoteSessionPermissions: new Map([['remote-owner', { 2: 2 }]]) };
    assert.equal(module._canUserWithContext('user', 'entity:spawn', { layerId: -2, entityType: 'core:file' }), false);
    assert.equal(module._canUserWithContext('user', 'entity:spawn', { layerId: -2, entityType: 'core:cube' }), true);
    module.remoteSessionPermissions.get('remote-owner')[2] = 3;
    assert.equal(module._canUserWithContext('user', 'entity:spawn', { layerId: -2, entityType: 'core:file' }), true);
    assert.ok(h.reads.includes(-2));
    h.state.level = 4;
    h.state.context.owner = null;
    assert.ok(getSpaceUserRestriction(h.grid, 'entity:spawn', { entityType: 'core:file' }),
        'an unresolved remote owner must not inherit the user’s local owner role');
});

test('blocked OS file/folder placement and Inventory manifests do not ingest bytes or consume stored items', async () => {
    const h = harness({ blockFilePlacement: true });
    let spawned = 0, cancelled = 0, prepared = 0;
    h.modules.set('core.entities', { api: { spawn: () => { spawned++; } } });
    h.modules.set('core.storage', { api: { cancelLocalFileReference: () => { cancelled++; } } });
    h.modules.set('core.files', { api: { prepareManifestForCurrentSpace: () => { prepared++; } } });
    const files = new FileManager(h.grid);
    assert.equal(await files.spawnFileEntity({ name: 'test.glb' }, { x: 0, y: 1, z: 0 }), null);
    assert.equal(await files.spawnDirectoryEntity({ name: 'folder' }, { x: 0, y: 1, z: 0 }), null);
    const inventory = new InventoryManager(h.grid);
    const meta = { cid: 'stored', name: 'avatar.vrm', hash: 'a'.repeat(64) };
    inventory.items = [meta];
    assert.deepEqual(await inventory.placeInWorld(['stored'], [], { x: 0, y: 1, z: 0 }, { keep: false }), []);
    assert.deepEqual(inventory.items, [meta]);
    assert.equal(await inventory._spawnManifest(meta, { x: 0, y: 1, z: 0 }), null);
    assert.equal(await inventory._spawnManifest({ ...meta, isDirectory: true }, { x: 0, y: 1, z: 0 }), null);
    assert.equal(spawned, 0);
    assert.equal(prepared, 0);
    assert.equal(cancelled, 1);
    assert.equal(meta.cid, 'stored');
    assert.match(h.notifications[0], /Placing files is blocked/);
});

test('selection blocks click, marquee, Objects hierarchy, and grabbing while allowing media controls', async () => {
    const h = harness({ blockObjectSelection: true });
    let mediaClicks = 0, mediaToggles = 0;
    const entity = { id: 'file', type: 'core:file', data: { owner: 'user' }, mesh: new THREE.Group(),
        isMediaFile: () => true, toggleMediaControls: () => { mediaToggles++; },
        mediaControls: { handleMouseDown: () => { mediaClicks++; return true; } } };
    h.modules.set('core.entities', { api: { get: () => entity, getAll: () => [entity] } });
    const world = new WorldInteractions(h.grid);
    world._watchMediaToggleClick = () => {};
    world._getActiveEntity = () => entity;
    const objects = new ObjectsMenu(h.grid);
    const gestures = new TransformGestureManager(h.grid, world);
    assert.equal(gestures.begin('file', { historyLabel: 'XR grab' }), null);
    world._onCameraSelectionClick({ entityId: 'file' });
    world._onWorldMouseDown({ button: 0, screenX: 1, screenY: 1 });
    world._selectInRect(0, 0, 100, 100);
    await world._onEntityMouseDown({ entityId: 'file', screenX: 1, screenY: 1 });
    assert.equal(world.selection.size, 0);
    assert.equal(world.boxState, null);
    assert.equal(world.dragState, null);
    assert.equal(objects._isSelectableEntity(entity), false);
    world._onCameraSelectionClick({ entityId: 'file', object: { userData: { mediaAction: 'play' } } });
    assert.equal(mediaClicks, 1);
    assert.equal(mediaToggles, 1);
    let disposed = 0;
    world.selection.set('file', { entity, helper: { removeFromParent() {}, dispose() { disposed++; } } });
    world._enforceSelectionPolicy();
    assert.equal(world.selection.size, 0);
    assert.equal(disposed, 1);
    h.component.properties.blockObjectSelection = false;
    assert.equal(objects._isSelectableEntity(entity), true);
});


test('custom user movement is opt-in and preserves caller defaults without mutating preferences', () => {
    const h = harness({ movementSpeed: 2, gravity: 4 });
    const defaults = Object.freeze({ movementSpeed: 9, sprintSpeed: 18, crouchSpeed: 3,
        flySpeed: 12, flySprintSpeed: 36, jumpSpeed: 7, gravity: 20, movementAcceleration: 8 });
    assert.deepEqual(getSpaceUserMovementSettings(h.grid, defaults), defaults);
    assert.notEqual(getSpaceUserMovementSettings(h.grid, defaults), defaults);
    h.component.properties.customMovementEnabled = true;
    assert.deepEqual(getSpaceUserMovementSettings(h.grid, defaults), { ...defaults, movementSpeed: 2, gravity: 4 });
    h.component.properties.customMovementEnabled = false;
    assert.deepEqual(getSpaceUserMovementSettings(h.grid, defaults), defaults);
    assert.equal(defaults.movementSpeed, 9);
    assert.equal(h.component.properties.movementSpeed, 2);
    assert.deepEqual(getSpaceUserMovementSettings(null), {
        movementSpeed: 6, sprintSpeed: 15, crouchSpeed: 2.4, flySpeed: 6,
        flySprintSpeed: 15, jumpSpeed: 5.5, gravity: 16, movementAcceleration: 10
    });
});

test('user movement settings clamp authored extremes and ignore malformed or missing numbers', () => {
    const h = harness({ customMovementEnabled: true,
        movementSpeed: -10, sprintSpeed: 1e9, crouchSpeed: -1, flySpeed: 1e9,
        flySprintSpeed: -3, jumpSpeed: 1e9, gravity: -20, movementAcceleration: 1e9 });
    assert.deepEqual(getSpaceUserMovementSettings(h.grid), {
        movementSpeed: 0, sprintSpeed: 100, crouchSpeed: 0, flySpeed: 1000,
        flySprintSpeed: 0, jumpSpeed: 100, gravity: 0, movementAcceleration: 100
    });
    Object.assign(h.component.properties, {
        movementSpeed: '12', sprintSpeed: NaN, crouchSpeed: null, flySpeed: false,
        flySprintSpeed: Infinity, jumpSpeed: 0, gravity: 0, movementAcceleration: -1
    });
    assert.deepEqual(getSpaceUserMovementSettings(h.grid), {
        movementSpeed: 6, sprintSpeed: 15, crouchSpeed: 2.4, flySpeed: 6,
        flySprintSpeed: 15, jumpSpeed: 0, gravity: 0, movementAcceleration: 0.1
    });
    delete h.component.properties.gravity;
    assert.equal(getSpaceUserMovementSettings(h.grid, { gravity: 3 }).gravity, 3);
});

test('user movement follows the active runtime layer and live component/module lifecycle', () => {
    const h = harness({ customMovementEnabled: true, gravity: 3, movementSpeed: 2 });
    h.components.set(3, [{ type: 'space-users', properties: { customMovementEnabled: true, gravity: 80 } }]);
    assert.equal(getSpaceUserMovementSettings(h.grid).gravity, 3, 'visible overlay does not contribute');
    h.component.properties.gravity = 5;
    assert.equal(getSpaceUserMovementSettings(h.grid).gravity, 5, 'authored edits are read live');
    h.state.layer = 3;
    assert.equal(getSpaceUserMovementSettings(h.grid).gravity, 80);
    h.state.layer = -2;
    h.components.set(-2, [h.component]);
    h.components.set(2, []);
    assert.equal(getSpaceUserMovementSettings(h.grid).gravity, 5, 'visiting uses its active runtime layer');
    h.component.enabled = false;
    assert.equal(getSpaceUserMovementSettings(h.grid).gravity, 16);
    h.component.enabled = true;
    for (const state of ['disabled', 'unloading', 'error']) {
        h.state.componentState = state;
        assert.equal(getSpaceUserMovementSettings(h.grid).gravity, 16);
    }
    h.state.componentState = 'loaded';
    h.modules.set('core.spaces', { api: { getActiveLayer: () => 4, getSpaceComponents: () => [] } });
    assert.equal(getSpaceUserMovementSettings(h.grid).gravity, 16, 'replacement modules resolve live');
    h.modules.delete('core.spaces');
    assert.equal(getSpaceUserMovementSettings(h.grid).gravity, 16);
});
