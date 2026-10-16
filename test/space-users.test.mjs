import test from 'node:test';
import assert from 'node:assert/strict';

import {
    createSpaceUsersComponentDefinition,
    SpaceUsersComponentRuntime
} from '../src/modules/core/components/builtins/SpaceUsersComponent.js';

test('Users is a single space component with starting and enforced movement controls', () => {
    const definition = createSpaceUsersComponentDefinition();
    assert.equal(definition.type, 'space-users');
    assert.equal(definition.version, 7);
    assert.equal(definition.displayName, 'Users');
    assert.deepEqual(definition.targets, ['space']);
    assert.equal(definition.allowMultiple, false);
    assert.deepEqual(definition.defaultProperties, {
        startingMode: 'fly',
        enforceMode: 'none',
        disableTeleportToSpawn: false,
        disableTeleportation: false,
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
