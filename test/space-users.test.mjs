// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';

import {
    createSpaceUsersComponentDefinition,
    SpaceUsersComponentRuntime
} from '../src/modules/core/components/builtins/SpaceUsersComponent.js';

test('Users is a single space component with starting and enforced movement controls', () => {
    const definition = createSpaceUsersComponentDefinition();
    assert.equal(definition.type, 'space-users');
    assert.equal(definition.version, 8);
    assert.equal(definition.displayName, 'Users');
    assert.deepEqual(definition.targets, ['space']);
    assert.equal(definition.allowMultiple, false);
    assert.deepEqual(definition.defaultProperties, {
        startingMode: 'fly',
        enforceMode: 'none',
        customMovementEnabled: false,
        movementSpeed: 6,
        sprintSpeed: 15,
        crouchSpeed: 2.4,
        flySpeed: 6,
        flySprintSpeed: 15,
        jumpSpeed: 5.5,
        gravity: 16,
        movementAcceleration: 10,
        fallResetEnabled: false,
        fallResetDistance: 100,
        disableTeleportToSpawn: false,
        disableTeleportation: false,
        blockFilePlacement: false,
        blockObjectSpawning: false,
        blockObjectSelection: false,
        disableInteractionHighlight: false,
        exemptInteractionAdmins: true,
        blockCustomAnimations: false,
        blockBuiltinEmotes: false,
        forceIdentityDiscs: false,
        exemptIdentityDiscAdmins: false,
        exemptIdentityDiscEditors: false,
        identityDiscExemptUsers: []
    });
    assert.equal(definition.propertySchema.blockFlying, undefined);
    assert.equal(definition.propertySchema.forceWalking, undefined);
    assert.deepEqual(definition.propertySchema.startingMode.options, [
        { value: 'fly', label: 'Fly Mode' },
        { value: 'walk', label: 'Walk Mode' }
    ]);
    assert.deepEqual(definition.propertySchema.enforceMode.options, [
        { value: 'none', label: 'None' },
        { value: 'fly', label: 'Fly Mode' },
        { value: 'walk', label: 'Walk Mode' }
    ]);

    const migratedFly = definition.migrations[1]({
        id: 'legacy-users',
        type: definition.type,
        version: 1,
        enabled: true,
        properties: { blockFlying: true, forceWalking: false }
    });
    assert.equal(migratedFly.version, 2);
    assert.deepEqual(migratedFly.properties, { startingMode: 'fly' });
    const migratedFlyV3 = definition.migrations[2](migratedFly);
    assert.equal(migratedFlyV3.version, 3);
    assert.deepEqual(migratedFlyV3.properties, {
        startingMode: 'fly',
        enforceMode: 'none'
    });

    const migratedWalk = definition.migrations[1]({
        id: 'legacy-walk-users',
        type: definition.type,
        version: 1,
        enabled: true,
        properties: { blockFlying: false, forceWalking: true }
    });
    assert.deepEqual(migratedWalk.properties, { startingMode: 'walk' });
    assert.deepEqual(definition.migrations[2](migratedWalk).properties, {
        startingMode: 'walk',
        enforceMode: 'none'
    });
});

test('Users runtime applies one starting mode on space entry without forcing later changes', () => {
    const definition = createSpaceUsersComponentDefinition();
    const component = {
        id: 'space-users-1',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: { startingMode: 'fly', enforceMode: 'none' }
    };
    const changes = [];
    let walkMode = true;
    const scene = { api: {
        getWalkMode() {
            return walkMode;
        },
        setWalkMode(enabled, options) {
            walkMode = enabled;
            changes.push({ enabled, options: { ...options } });
            return enabled;
        }
    } };
    const context = {
        target: { kind: 'space', id: '3' },
        getComponent: () => component,
        grid: { modules: { get: (id) => id === 'core.scene' ? scene : null } }
    };

    const runtime = new SpaceUsersComponentRuntime(context);
    runtime.start();
    runtime.update();
    runtime.updateFrame();
    assert.deepEqual(changes, [], 'creation and editing do not change active users');
    assert.equal(runtime.needsUpdate, false);
    assert.equal(runtime.handleEvent('message'), false);
    assert.equal(runtime.handleEvent('space-enter'), true);
    assert.deepEqual(changes, [{ enabled: false, options: { persist: false } }]);

    component.properties.startingMode = 'walk';
    runtime.update();
    assert.equal(changes.length, 1, 'editing waits for the next entry');
    assert.equal(runtime.handleEvent('space-enter'), true);
    assert.deepEqual(changes.at(-1), { enabled: true, options: { persist: false } });

    runtime.destroy();
    assert.equal(runtime.handleEvent('space-enter'), false);
    assert.equal(changes.length, 2);
});

test('Users runtime immediately enforces fly or walk without changing the personal preference', () => {
    const component = {
        id: 'space-users-enforced',
        type: 'space-users',
        version: 3,
        enabled: true,
        properties: { startingMode: 'fly', enforceMode: 'none' }
    };
    const changes = [];
    let walkMode = false;
    const scene = { api: {
        getWalkMode: () => walkMode,
        setWalkMode(enabled, options) {
            walkMode = enabled;
            changes.push({ enabled, options: { ...options } });
            return enabled;
        }
    } };
    const runtime = new SpaceUsersComponentRuntime({
        target: { kind: 'space', id: '3' },
        getComponent: () => component,
        grid: { modules: { get: (id) => id === 'core.scene' ? scene : null } }
    });

    runtime.start();
    assert.equal(runtime.needsUpdate, false);
    component.properties.enforceMode = 'walk';
    runtime.update();
    assert.equal(runtime.needsUpdate, true);
    assert.deepEqual(changes, [{
        enabled: true,
        options: { persist: false, updatePreference: false }
    }]);

    // A user toggle is corrected on the next component frame.
    walkMode = false;
    runtime.updateFrame();
    assert.deepEqual(changes.at(-1), {
        enabled: true,
        options: { persist: false, updatePreference: false }
    });

    // Matching frames are no-ops, preserving the scene's jump gesture state.
    const enforcedChangeCount = changes.length;
    runtime.updateFrame();
    assert.equal(changes.length, enforcedChangeCount);

    component.properties.enforceMode = 'fly';
    runtime.update();
    assert.deepEqual(changes.at(-1), {
        enabled: false,
        options: { persist: false, updatePreference: false }
    });

    component.properties.enforceMode = 'none';
    runtime.update();
    assert.equal(runtime.needsUpdate, false);
    assert.equal(walkMode, false, 'stopping enforcement restores the displaced mode');
    assert.deepEqual(changes.at(-1), {
        enabled: false,
        options: { persist: false, updatePreference: false }
    });
    walkMode = true;
    runtime.updateFrame();
    assert.equal(changes.at(-1).enabled, false, 'none stops correcting user changes');
});

test('Users runtime restores the latest mode selected while enforcement is active', () => {
    const component = {
        properties: { startingMode: 'walk', enforceMode: 'walk' }
    };
    const changes = [];
    let walkMode = true;
    const runtime = new SpaceUsersComponentRuntime({
        target: { kind: 'space', id: '3' },
        getComponent: () => component,
        grid: { modules: { get: () => ({ api: {
            getWalkMode: () => walkMode,
            setWalkMode(enabled, options) {
                walkMode = enabled;
                changes.push({ enabled, options: { ...options } });
            }
        } }) } }
    });

    runtime.start();
    assert.deepEqual(changes, [], 'matching enforcement does not rewrite the mode');

    walkMode = false;
    runtime.updateFrame();
    assert.equal(walkMode, true, 'the attempted toggle is corrected while enforced');

    component.properties.enforceMode = 'none';
    runtime.update();
    assert.equal(walkMode, false, 'ending enforcement restores the latest user choice');
    assert.deepEqual(changes.at(-1), {
        enabled: false,
        options: { persist: false, updatePreference: false }
    });
});

test('Users runtime restores the displaced movement mode when disabled or detached', () => {
    const component = {
        properties: { startingMode: 'fly', enforceMode: 'fly' }
    };
    const changes = [];
    let walkMode = true;
    const runtime = new SpaceUsersComponentRuntime({
        target: { kind: 'space', id: '3' },
        getComponent: () => component,
        grid: { modules: { get: () => ({ api: {
            getWalkMode: () => walkMode,
            setWalkMode(enabled, options) {
                walkMode = enabled;
                changes.push({ enabled, options: { ...options } });
            }
        } }) } }
    });

    runtime.start();
    assert.equal(walkMode, false);
    runtime.destroy();
    assert.equal(walkMode, true);
    assert.deepEqual(changes.at(-1), {
        enabled: true,
        options: { persist: false, updatePreference: false }
    });

    runtime.destroy();
    assert.equal(changes.length, 2, 'repeated cleanup does not restore twice');
});

test('Users runtime gives an enforced mode precedence on space entry', () => {
    const component = {
        properties: { startingMode: 'fly', enforceMode: 'walk' }
    };
    const changes = [];
    let walkMode = false;
    const runtime = new SpaceUsersComponentRuntime({
        target: { kind: 'space', id: '3' },
        getComponent: () => component,
        grid: { modules: { get: () => ({ api: {
            getWalkMode: () => walkMode,
            setWalkMode(enabled, options) {
                walkMode = enabled;
                changes.push({ enabled, options: { ...options } });
            }
        } }) } }
    });

    runtime.start();
    assert.equal(runtime.handleEvent('space-enter'), true);
    assert.deepEqual(changes, [{
        enabled: true,
        options: { persist: false, updatePreference: false }
    }]);
});

test('Users runtime rejects object hosts', () => {
    const runtime = new SpaceUsersComponentRuntime({
        target: { kind: 'object', id: 'cube' },
        getComponent: () => ({ properties: {} }),
        grid: { modules: { get: () => null } }
    });
    assert.throws(() => runtime.start(), /requires a space host/);
});


test('Users v3 migration preserves movement and leaves forced identity discs off', () => {
    const definition = createSpaceUsersComponentDefinition();
    const migrated = definition.migrations[3]({ id: 'users', type: 'space-users', version: 3,
        enabled: false, properties: { startingMode: 'walk', enforceMode: 'fly' } });
    assert.equal(migrated.version, 4);
    assert.equal(migrated.enabled, false);
    assert.deepEqual(migrated.properties, { startingMode: 'walk', enforceMode: 'fly', forceIdentityDiscs: false });
    assert.equal(definition.propertySchema.forceIdentityDiscs.type, 'boolean');
});


test('Users v4 migration preserves forced discs and defaults both exemptions off', () => {
    const definition = createSpaceUsersComponentDefinition();
    const upgraded = definition.migrations[4]({ type: 'space-users', version: 4, enabled: false,
        properties: { forceIdentityDiscs: true, enforceMode: 'walk' } });
    assert.equal(upgraded.version, 5);
    assert.equal(upgraded.enabled, false);
    assert.deepEqual(upgraded.properties, { forceIdentityDiscs: true, enforceMode: 'walk',
        exemptIdentityDiscAdmins: false, exemptIdentityDiscEditors: false });
});


test('Users v5 migration preserves role exemptions and starts with no individual exemptions', () => {
    const definition = createSpaceUsersComponentDefinition();
    const migrated = definition.migrations[5]({ version: 5, enabled: false,
        properties: { forceIdentityDiscs: true, exemptIdentityDiscAdmins: true, exemptIdentityDiscEditors: false } });
    assert.equal(migrated.version, 6);
    assert.equal(migrated.enabled, false);
    assert.deepEqual(migrated.properties, { forceIdentityDiscs: true, exemptIdentityDiscAdmins: true,
        exemptIdentityDiscEditors: false, identityDiscExemptUsers: [] });
    assert.equal(definition.propertySchema.identityDiscExemptUsers.editor, 'user-list');
});

test('Users v7 migration preserves authored settings and defaults teleport restrictions off', () => {
    const definition = createSpaceUsersComponentDefinition();
    const component = { type: 'space-users', version: 6, enabled: false,
        properties: { enforceMode: 'walk', forceIdentityDiscs: true, identityDiscExemptUsers: ['alex'] } };
    const migrated = definition.migrations[6](component);
    assert.equal(migrated.version, 7);
    assert.equal(migrated.enabled, false);
    assert.deepEqual(migrated.properties, { ...component.properties,
        disableTeleportToSpawn: false, disableTeleportation: false });
    assert.equal(definition.propertySchema.disableTeleportToSpawn.type, 'boolean');
    assert.equal(definition.propertySchema.disableTeleportation.type, 'boolean');
});


test('Users fall recovery is opt-in, migrates safely, and exposes an editable distance', () => {
    const definition = createSpaceUsersComponentDefinition();
    assert.equal(definition.defaultProperties.fallResetEnabled, false);
    assert.equal(definition.defaultProperties.fallResetDistance, 100);
    assert.equal(definition.propertySchema.fallResetEnabled.type, 'boolean');
    assert.equal(definition.propertySchema.fallResetDistance.min, 1);
    const migrated = definition.migrations[7]({ version: 7, enabled: false,
        properties: { startingMode: 'walk', disableTeleportation: true } });
    assert.equal(migrated.version, 8);
    assert.equal(migrated.enabled, false);
    assert.deepEqual(migrated.properties, { startingMode: 'walk', disableTeleportation: true,
        fallResetEnabled: false, fallResetDistance: 100 });
});

function createFallHarness() {
    const component = { properties: { enforceMode: 'none', fallResetEnabled: true, fallResetDistance: 100 } };
    let activeLayer = 3;
    let resets = 0;
    const spawn = { type: 'space-spawn-point', enabled: true, properties: { x: 12, y: 6, z: -8, yaw: 90 } };
    const scene = {
        camera: new THREE.PerspectiveCamera(), walkMode: true, walkGrounded: false,
        walkVerticalVelocity: -20, freeLookDelta: { x: 3, y: 2 },
        api: {
            getWalkMode: () => scene.walkMode,
            getViewMode: () => 'spatial',
            getPlayerPose: () => ({ position: { y: scene.camera.position.y } }),
            resetMovement: () => { resets++; scene.walkVerticalVelocity = 0; }
        }
    };
    scene.camera.position.set(80, -101, 0);
    const modules = new Map([
        ['core.scene', scene], ['core.spaces', { api: {
            getActiveLayer: () => activeLayer,
            getSpaceComponents: () => [spawn]
        } }]
    ]);
    const context = { target: { kind: 'space', id: '3' }, getComponent: () => component,
        grid: { modules: { get: (id) => modules.get(id) } } };
    const runtime = new SpaceUsersComponentRuntime(context);
    runtime.start();
    return { runtime, component, scene, spawn, modules,
        resets: () => resets, setActiveLayer: (value) => { activeLayer = value; } };
}

test('enabled fall recovery uses current spawn and clears momentum once below the threshold', () => {
    const h = createFallHarness();
    h.scene.camera.position.y = -100;
    h.runtime.updateFrame();
    assert.equal(h.resets(), 0, 'threshold is measured below Y=0');
    h.component.properties.fallResetDistance = 50;
    h.spawn.properties.x = 24;
    h.component.properties.disableTeleportation = true;
    h.runtime.updateFrame();
    assert.deepEqual(h.scene.camera.position.toArray(), [24, 6, -8]);
    assert.equal(h.scene.walkVerticalVelocity, 0);
    assert.deepEqual(h.scene.freeLookDelta, { x: 0, y: 0 });
    assert.equal(h.scene.walkMode, true);
    assert.equal(h.resets(), 1);
    h.runtime.updateFrame();
    assert.equal(h.resets(), 1, 'no repeated relocation at spawn');
});

test('fall recovery skips disabled, grounded, rising, Fly, Flatland and inactive-layer users', () => {
    const scenarios = [
        h => { h.component.properties.fallResetEnabled = false; h.runtime.update(); },
        h => { h.scene.walkGrounded = true; },
        h => { h.scene.walkVerticalVelocity = 2; },
        h => { h.scene.walkMode = false; },
        h => { h.scene.api.getViewMode = () => 'flatland'; },
        h => { h.setActiveLayer(4); },
        h => { h.scene.camera.position.y = NaN; },
        h => { h.runtime.destroy(); }
    ];
    for (const setup of scenarios) {
        const h = createFallHarness();
        setup(h);
        h.runtime.updateFrame();
        assert.equal(h.resets(), 0);
    }
});

test('fall recovery resolves replacement modules and falls back to entry spawn', () => {
    const h = createFallHarness();
    h.spawn.enabled = false;
    const replacement = { ...h.scene, camera: new THREE.PerspectiveCamera() };
    replacement.camera.position.y = -101;
    replacement.api = { ...h.scene.api, getPlayerPose: () => ({ position: { y: -101 } }) };
    h.modules.set('core.scene', replacement);
    h.runtime.updateFrame();
    assert.deepEqual(replacement.camera.position.toArray(), [0, 5, 10]);
    assert.deepEqual(h.scene.camera.position.toArray(), [80, -101, 0]);
    h.component.properties.fallResetEnabled = false;
    h.runtime.update();
    assert.equal(h.runtime.needsUpdate, false);
    h.component.properties.fallResetEnabled = true;
    h.runtime.update();
    assert.equal(h.runtime.needsUpdate, true);
});


test('Users movement settings extend version 8 safely and reject invalid authored physics', () => {
    const registry = new ComponentRegistry();
    registry.register(createSpaceUsersComponentDefinition());
    const saved = { id: 'existing-users', type: 'space-users', version: 8, enabled: true,
        properties: { startingMode: 'walk', enforceMode: 'none' } };
    const prepared = registry.prepare(saved, 'space');
    assert.deepEqual(prepared.errors, []);
    assert.equal(prepared.migrated, false);
    assert.equal(prepared.component.version, 8);
    assert.equal(prepared.component.properties.customMovementEnabled, false);
    assert.equal(prepared.component.properties.gravity, 16);
    assert.equal(saved.properties.customMovementEnabled, undefined, 'loading does not mutate source data');
    for (const properties of [
        { movementSpeed: -1 }, { sprintSpeed: 101 }, { crouchSpeed: -1 },
        { flySpeed: 1001 }, { flySprintSpeed: -1 }, { jumpSpeed: 101 },
        { gravity: -1 }, { movementAcceleration: 0 }, { movementAcceleration: 101 }
    ]) {
        assert.ok(registry.prepare({ ...saved,
            properties: { ...saved.properties, customMovementEnabled: true, ...properties }
        }, 'space').errors.length, JSON.stringify(properties));
    }
    assert.deepEqual(registry.prepare({ ...saved, properties: { ...saved.properties,
        customMovementEnabled: true, movementSpeed: 0, sprintSpeed: 0, crouchSpeed: 0,
        flySpeed: 0, flySprintSpeed: 0, jumpSpeed: 0, gravity: 0, movementAcceleration: 0.1
    } }, 'space').errors, []);
});

test('XR owns enforced mode and fall relocation without modifying the desktop camera', () => {
    const changes = [];
    const runtime = new SpaceUsersComponentRuntime({
        target: { kind: 'space', id: 0 },
        getComponent: () => ({ properties: { enforceMode: 'walk', startingMode: 'fly', fallResetEnabled: true } }),
        grid: { modules: { get(id) {
            if (id === 'core.webxr') return { api: { isPresenting: () => true,
                setMovementMode: mode => { changes.push(mode); return true; } } };
            if (id === 'core.scene') return { api: {
                setWalkMode() { assert.fail('XR policy changed desktop walk state'); }
            } };
            return null;
        } } }
    });
    runtime.start();
    runtime.updateFrame();
    assert.equal(runtime._recoverFromFall(), false);
    runtime._applyMode('fly');
    assert.deepEqual(changes, ['fly']);
    runtime.destroy();
});
