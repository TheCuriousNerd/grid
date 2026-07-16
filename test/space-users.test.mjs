import test from 'node:test';
import assert from 'node:assert/strict';

import {
    createSpaceUsersComponentDefinition,
    SpaceUsersComponentRuntime
} from '../src/modules/core/components/builtins/SpaceUsersComponent.js';

test('Users is a single space component with one movement control', () => {
    const definition = createSpaceUsersComponentDefinition();
    assert.equal(definition.type, 'space-users');
    assert.equal(definition.version, 2);
    assert.equal(definition.displayName, 'Users');
    assert.deepEqual(definition.targets, ['space']);
    assert.equal(definition.allowMultiple, false);
    assert.deepEqual(definition.defaultProperties, {
        startingMode: 'fly'
    });
    assert.equal(definition.propertySchema.blockFlying, undefined);
    assert.equal(definition.propertySchema.forceWalking, undefined);
    assert.deepEqual(definition.propertySchema.startingMode.options, [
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

    const migratedWalk = definition.migrations[1]({
        id: 'legacy-walk-users',
        type: definition.type,
        version: 1,
        enabled: true,
        properties: { blockFlying: false, forceWalking: true }
    });
    assert.deepEqual(migratedWalk.properties, { startingMode: 'walk' });
});

test('Users runtime applies one starting mode on space entry without forcing later changes', () => {
    const definition = createSpaceUsersComponentDefinition();
    const component = {
        id: 'space-users-1',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: { startingMode: 'fly' }
    };
    const changes = [];
    const scene = { api: {
        setWalkMode(enabled, options) {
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
    assert.deepEqual(changes, [], 'creation and editing do not change active users');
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

test('Users runtime rejects object hosts', () => {
    const runtime = new SpaceUsersComponentRuntime({
        target: { kind: 'object', id: 'cube' },
        getComponent: () => ({ properties: {} }),
        grid: { modules: { get: () => null } }
    });
    assert.throws(() => runtime.start(), /requires a space host/);
});
