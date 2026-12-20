// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { AnimationBindingManager } from '../src/modules/core/components/AnimationBindingManager.js';
import { animationBindingKey } from '../src/modules/core/components/AnimationAssets.js';
import { createComponentPropertySchema } from '../src/modules/core/components/ComponentSchema.js';
import { getEntityPersistenceTransform } from '../src/modules/core/entities/Entity.js';

function objectBinding(path = ['transform', 'position', 'x'], valueType = 'number') {
    return {
        target: {
            kind: 'object', scope: 'self', state: 'resolved', objectId: 'self'
        },
        path,
        valueType
    };
}

function componentBinding(path = ['properties', 'gain'], valueType = 'number') {
    return {
        target: {
            kind: 'component', scope: 'space', state: 'resolved',
            objectId: 'object-a', componentId: 'component-a'
        },
        path,
        valueType
    };
}

function contribution(binding, value, overrides = {}) {
    return {
        binding,
        bindingKey: animationBindingKey(binding),
        valueType: binding.valueType,
        value,
        weight: 1,
        blend: 'override',
        priority: 0,
        ...overrides
    };
}

function entity(id = 'object-a', x = 10) {
    const mesh = new THREE.Object3D();
    const result = {
        id,
        data: {
            position: { x, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0 },
            scale: { x: 1, y: 1, z: 1 }
        },
        position: new THREE.Vector3(x, 0, 0),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1),
        mesh
    };
    mesh.position.copy(result.position);
    return result;
}

test('animation bindings layer owners over an exact persistence-safe transform base', () => {
    const object = entity();
    const manager = new AnimationBindingManager({
        resolveObject: ({ objectId }) => objectId === object.id ? object : null
    });
    const binding = objectBinding();
    const ownerA = Symbol('owner-a');
    const ownerB = Symbol('owner-b');
    const options = { sourceTarget: { kind: 'object', id: object.id } };

    assert.equal(manager.applyAnimationContributions(
        ownerA, [contribution(binding, 20)], options
    ).applied, 1);
    assert.equal(object.position.x, 20);
    assert.equal(getEntityPersistenceTransform(object).position.x, 10,
        'persistence reads the authored base while presentation is active');
    assert.equal(object.data.position.x, 10, 'presentation does not edit serialized entity data');

    manager.applyAnimationContributions(ownerB, [contribution(binding, 4, {
        blend: 'additive', weight: 0.5, priority: 1
    })], options);
    assert.equal(object.position.x, 22);
    assert.equal(manager.clearAnimationContributions(ownerB), true);
    assert.equal(object.position.x, 20);
    assert.equal(manager.clearAnimationContributions(ownerA), true);
    assert.equal(object.position.x, 10);
    assert.equal(getEntityPersistenceTransform(object), object,
        'the persistence override is released with the final animation owner');
});

test('transform restore preserves later world edits and can reconcile a new authored base', () => {
    const object = entity();
    const manager = new AnimationBindingManager({ resolveObject: () => object });
    const binding = objectBinding();
    const options = { sourceTarget: { kind: 'object', id: object.id } };

    const first = Symbol('first');
    manager.applyAnimationContributions(first, [contribution(binding, 20)], options);
    object.position.x = 99;
    manager.clearAnimationContributions(first);
    assert.equal(object.position.x, 99,
        'clearing an old lease does not clobber a later external transform');

    const second = Symbol('second');
    manager.applyAnimationContributions(second, [contribution(binding, 20)], options);
    object.position.x = 30;
    assert.equal(manager.reconcilePersistenceTransform(), true);
    assert.equal(object.position.x, 20, 'presentation is recomputed over the adopted base');
    assert.equal(getEntityPersistenceTransform(object).position.x, 30);
    manager.clearAnimationContributions(second);
    assert.equal(object.position.x, 30, 'release restores the reconciled authored base');
});

test('reconciling an unrelated transform edit preserves presentation-controlled authored axes', () => {
    const object = entity();
    const manager = new AnimationBindingManager({ resolveObject: () => object });
    const binding = objectBinding();
    const owner = Symbol('presentation-owner');
    const options = { sourceTarget: { kind: 'object', id: object.id } };

    manager.applyAnimationContributions(owner, [contribution(binding, 20)], options);
    object.rotation.y = 0.75;

    assert.equal(manager.reconcilePersistenceTransform(), true);
    const authored = getEntityPersistenceTransform(object);
    assert.equal(authored.position.x, 10,
        'the animated presentation value is not adopted by an unrelated edit');
    assert.equal(authored.rotation.y, 0.75, 'the edited axis is adopted into the authored base');
    assert.equal(object.position.x, 20, 'presentation is restored over the merged authored base');

    manager.clearAnimationContributions(owner);
    assert.equal(object.position.x, 10);
    assert.equal(object.rotation.y, 0.75);
});

test('self bindings resolve per source object and reject overlapping transform paths', () => {
    const a = entity('a', 1);
    const b = entity('b', 2);
    const objects = new Map([[a.id, a], [b.id, b]]);
    const manager = new AnimationBindingManager({
        resolveObject: ({ objectId }) => objects.get(objectId) || null
    });
    const binding = objectBinding();
    manager.applyAnimationContributions(Symbol('a'), [contribution(binding, 11)], {
        sourceTarget: { kind: 'object', id: 'a' }
    });
    manager.applyAnimationContributions(Symbol('b'), [contribution(binding, 22)], {
        sourceTarget: { kind: 'object', id: 'b' }
    });
    assert.equal(a.position.x, 11);
    assert.equal(b.position.x, 22);

    const overlap = objectBinding(['transform', 'position'], 'vector3');
    const result = manager.applyAnimationContributions(
        Symbol('overlap'),
        [contribution(overlap, { x: 5, y: 5, z: 5 })],
        { sourceTarget: { kind: 'object', id: 'a' } }
    );
    assert.equal(result.applied, 0);
    assert.equal(result.diagnostics.some((entry) =>
        entry.code === 'overlapping-transform-binding'), true);
});

function setAtPath(root, path, value) {
    let parent = root;
    for (const segment of path.slice(0, -1)) parent = parent[segment];
    parent[path.at(-1)] = structuredClone(value);
}

function getAtPath(root, path) {
    let value = root;
    for (const segment of path) value = value?.[segment];
    return structuredClone(value);
}

test('component bindings require typed schema paths and a reversible presentation adapter', () => {
    const component = {
        id: 'component-a', enabled: true,
        properties: { gain: 1, tint: '#112233', offset: { x: 1, y: 2, z: 3 } }
    };
    const presentation = structuredClone(component.properties);
    const runtime = {
        captureAnimationValue(path) {
            return getAtPath(presentation, path);
        },
        applyAnimationPresentation(path, value) {
            setAtPath(presentation, path, value);
            return true;
        },
        clearAnimationPresentation(path, meta) {
            setAtPath(presentation, path, meta.base);
            return true;
        }
    };
    const definition = {
        propertyTreeSchema: createComponentPropertySchema({
            gain: { type: 'number' },
            tint: { type: 'color' },
            offset: { type: 'vector3' }
        }, component.properties)
    };
    const record = {
        component,
        definition,
        runtime,
        host: { target: { kind: 'object', id: 'object-a' } }
    };
    const manager = new AnimationBindingManager({ resolveComponent: () => record });
    const binding = componentBinding();
    const owner = Symbol('component-owner');

    const applied = manager.applyAnimationContributions(
        owner, [contribution(binding, 0.25)],
        { sourceTarget: { kind: 'object', id: 'source' }, preview: true }
    );
    assert.equal(applied.applied, 1);
    assert.equal(presentation.gain, 0.25);
    assert.equal(component.properties.gain, 1, 'component records remain authored data');
    const captured = manager.captureAnimationBindings([binding]);
    assert.equal(captured.get(animationBindingKey(binding)), 0.25);
    manager.clearAnimationContributions(owner);
    assert.equal(presentation.gain, 1, 'adapter restores the exact captured base');

    const wrongType = componentBinding(['properties', 'tint'], 'number');
    const rejected = manager.applyAnimationContributions(
        Symbol('wrong-type'), [contribution(wrongType, 2)], {}
    );
    assert.equal(rejected.applied, 0);
    assert.equal(rejected.diagnostics.some((entry) =>
        entry.code === 'component-type-mismatch'), true);
    assert.equal(component.properties.tint, '#112233');
});

test('active bindings recover deterministically when a missing target is restored or replaced', () => {
    let current = null;
    const manager = new AnimationBindingManager({
        resolveObject: ({ objectId }) => current?.id === objectId ? current : null
    });
    const binding = {
        ...objectBinding(),
        target: {
            kind: 'object', scope: 'space', state: 'resolved', objectId: 'recoverable'
        }
    };
    const owner = Symbol('recovery-owner');

    const missing = manager.applyAnimationContributions(
        owner,
        [contribution(binding, 20)]
    );
    assert.equal(missing.applied, 0);
    assert.equal(missing.diagnostics.some((entry) => entry.code === 'missing-object-target'), true);

    current = entity('recoverable', 5);
    assert.equal(manager.applyAnimationContributions(owner, [contribution(binding, 20)]).applied, 1);
    assert.equal(current.position.x, 20);
    assert.equal(getEntityPersistenceTransform(current).position.x, 5);

    const replaced = current;
    current = entity('recoverable', 8);
    const rebound = manager.applyAnimationContributions(owner, [contribution(binding, 30)]);
    assert.equal(rebound.applied, 1);
    assert.equal(rebound.diagnostics.some((entry) => entry.code === 'animation-target-rebound'), true);
    assert.equal(replaced.position.x, 5, 'the detached instance regains its exact authored base');
    assert.equal(getEntityPersistenceTransform(replaced), replaced);
    assert.equal(current.position.x, 30);
    assert.equal(getEntityPersistenceTransform(current).position.x, 8);

    const removedInstance = current;
    current = null;
    const removed = manager.applyAnimationContributions(owner, [contribution(binding, 40)]);
    assert.equal(removed.applied, 0);
    assert.equal(removedInstance.position.x, 8);
    assert.equal(getEntityPersistenceTransform(removedInstance), removedInstance);

    current = entity('recoverable', 12);
    assert.equal(manager.applyAnimationContributions(owner, [contribution(binding, 40)]).applied, 1);
    assert.equal(current.position.x, 40);
    manager.clearAnimationContributions(owner);
    assert.equal(current.position.x, 12);
});
