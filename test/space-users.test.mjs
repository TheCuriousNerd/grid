import test from 'node:test';
import assert from 'node:assert/strict';

import {
    createSpaceUsersComponentDefinition,
    SpaceUsersComponentRuntime
} from '../src/modules/core/components/builtins/SpaceUsersComponent.js';

test('Users is a single space component with independent movement controls', () => {
    const definition = createSpaceUsersComponentDefinition();
    assert.equal(definition.type, 'space-users');
    assert.equal(definition.displayName, 'Users');
    assert.deepEqual(definition.targets, ['space']);
    assert.equal(definition.allowMultiple, false);
    assert.deepEqual(definition.defaultProperties, {
        blockFlying: false,
        forceWalking: false
    });
    assert.equal(definition.propertySchema.blockFlying.type, 'boolean');
    assert.equal(definition.propertySchema.forceWalking.type, 'boolean');
});

test('Users runtime applies live edits and stale cleanup cannot reset its replacement', () => {
    const definition = createSpaceUsersComponentDefinition();
    const component = {
        id: 'space-users-1',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: { blockFlying: true, forceWalking: false }
    };
    let activeOwner = null;
    const applications = [];
    const resets = [];
    const scene = { api: {
        applyUserMovementPolicy(owner, value) {
            activeOwner = owner;
            applications.push({ owner, value: { ...value } });
            return true;
        },
        resetUserMovementPolicy(owner) {
            resets.push(owner);
            if (owner !== activeOwner) return false;
            activeOwner = null;
            return true;
        }
    } };
    const context = {
        target: { kind: 'space', id: '3' },
        getComponent: () => component,
        grid: { modules: { get: (id) => id === 'core.scene' ? scene : null } }
    };

    const original = new SpaceUsersComponentRuntime(context);
    original.start();
    assert.deepEqual(applications[0].value, {
        blockFlying: true,
        forceWalking: false
    });
    component.properties.forceWalking = true;
    original.update();
    assert.deepEqual(applications[1].value, {
        blockFlying: true,
        forceWalking: true
    });

    const replacement = new SpaceUsersComponentRuntime(context);
    replacement.start();
    const replacementOwner = activeOwner;
    assert.notEqual(replacementOwner, applications[0].owner);
    original.destroy();
    assert.equal(activeOwner, replacementOwner);
    replacement.destroy();
    assert.equal(activeOwner, null);
    assert.deepEqual(resets, [applications[0].owner, replacementOwner]);
});

test('Users runtime rejects object hosts', () => {
    const runtime = new SpaceUsersComponentRuntime({
        target: { kind: 'object', id: 'cube' },
        getComponent: () => ({ properties: {} }),
        grid: { modules: { get: () => null } }
    });
    assert.throws(() => runtime.start(), /requires a space host/);
});
