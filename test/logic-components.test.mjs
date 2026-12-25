// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
import {
    Entity,
    clearEntityPersistenceTransform,
    setEntityPersistenceTransform
} from '../src/modules/core/entities/Entity.js';
import { SpaceManager } from '../src/modules/core/spaces/SpaceManager.js';
import { ComponentRuntimeManager } from '../src/modules/core/components/ComponentRuntimeManager.js';
import { BehaviorRegistry } from '../src/modules/core/components/BehaviorRegistry.js';
import { createBehaviorComponentDefinition } from '../src/modules/core/components/builtins/BehaviorComponent.js';
import { STARTER_BEHAVIORS } from '../src/modules/core/components/builtins/StarterBehaviors.js';
import { createTriggerComponentDefinition } from '../src/modules/core/components/builtins/TriggerComponent.js';
import { createTriggerVolumeComponentDefinition } from '../src/modules/core/components/builtins/TriggerVolumeComponent.js';
import { createTimerSequenceComponentDefinition } from '../src/modules/core/components/builtins/TimerSequenceComponent.js';
import { createStateMachineComponentDefinition } from '../src/modules/core/components/builtins/StateMachineComponent.js';
import {
    TransformAnimatorComponentRuntime,
    createTransformAnimatorComponentDefinition
} from '../src/modules/core/components/builtins/TransformAnimatorComponent.js';

function waitForAsyncWork(turns = 8) {
    let promise = Promise.resolve();
    for (let index = 0; index < turns; index++) {
        promise = promise.then(() => new Promise((resolve) => setImmediate(resolve)));
    }
    return promise;
}

function action(componentId, actionName, args = {}) {
    return {
        id: `${componentId}:${actionName}:${Math.random()}`,
        type: 'invoke-component-action',
        target: { kind: 'component', objectId: 'self', componentId },
        actionName,
        args
    };
}

// Budgets high enough that no real component in these tests can reach them.
const UNMETERED_TEST_BUDGETS = Object.freeze({
    instance: { cpuMs: Infinity, gpu: Infinity, events: Infinity, queue: Infinity },
    type: { cpuMs: Infinity, gpu: Infinity, events: Infinity, queue: Infinity },
    space: { cpuMs: Infinity, gpu: Infinity, events: Infinity, queue: Infinity },
    global: { cpuMs: Infinity, gpu: Infinity, events: Infinity, queue: Infinity }
});

function createHarness(registry, behaviorRegistry = { get: () => null }) {
    const entities = new Map();
    const emitted = [];
    const commits = [];
    const pose = { position: { x: 20, y: 0, z: 0 }, rotation: { y: 0 } };
    const layers = {
        active: null,
        visible: new Set(),
        entities: new Map(),
        loadedEntities: null
    };
    let walkMode = true;
    let sharedTime = null;
    let runtime;
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.entities') return { api: { get: (key) => entities.get(key) || null } };
                if (id === 'core.scene') {
                    return {
                        api: {
                            getPlayerPose: () => structuredClone(pose),
                            getWalkMode: () => walkMode
                        }
                    };
                }
                if (id === 'core.spaces') {
                    return { api: {
                        commitEntityTransform: (id) => commits.push(id),
                        getActiveLayer: () => layers.active,
                        getVisibleLayerIds: () => layers.visible,
                        getEntityLayerId: (id) => layers.entities.get(id),
                        getLoadedEntityIds: () => layers.loadedEntities
                    } };
                }
                return null;
            },
            emit(name, payload) {
                emitted.push({ name, payload });
            }
        }
    };
    const module = {
        api: {
            getSharedPresentationTime() {
                return {
                    time: Number(sharedTime) || 0,
                    synchronized: Number.isFinite(sharedTime),
                    source: Number.isFinite(sharedTime)
                        ? 'replicated-authority'
                        : 'local-fallback'
                };
            },
            setComponentEnabled(target, componentId, enabled) {
                const component = entities.get(target.id)?.data.components
                    .find((candidate) => candidate.id === componentId);
                if (!component) return false;
                component.enabled = enabled;
                runtime.reconcileTarget(target);
                return true;
            },
            setComponentProperty(target, componentId, property, value) {
                const component = entities.get(target.id)?.data.components
                    .find((candidate) => candidate.id === componentId);
                if (!component) return false;
                component.properties[property] = structuredClone(value);
                runtime.reconcileTarget(target);
                return true;
            }
        }
    };
    // These tests are about component semantics, not scheduler budgets, which
    // have their own deterministic suite. The default budgets are wall-clock
    // measured, so on a loaded machine a descheduled frame is charged to the
    // component and throttles it — dropping updates these assertions depend on.
    runtime = new ComponentRuntimeManager(grid, registry, behaviorRegistry, module, {
        scheduler: { budgets: UNMETERED_TEST_BUDGETS }
    });
    return {
        runtime, entities, emitted, commits, pose, layers,
        setWalkMode(value) { walkMode = value; },
        setSharedTime(value) { sharedTime = value; }
    };
}

function registerReceiver(registry, operations) {
    registry.register({
        type: 'logic-receiver',
        version: 1,
        displayName: 'Logic Receiver',
        targets: ['object'],
        defaultProperties: {},
        propertySchema: {},
        actions: {
            record: {
                displayName: 'Record',
                execute(_runtime, args) {
                    operations.push(structuredClone(args));
                    return true;
                }
            }
        },
        createRuntime: () => ({})
    });
}

test('generic Trigger actions invoke registered component actions with JSON arguments', async () => {
    const registry = new ComponentRegistry();
    const operations = [];
    registerReceiver(registry, operations);
    registry.register(createTriggerComponentDefinition());
    const invalid = registry.create('trigger', {
        actions: [action('receiver', 'record', { value: 7 })]
    }, { id: 'trigger', targetKind: 'object' });
    const harness = createHarness(registry);
    const object = {
        id: 'object',
        data: {
            components: [
                registry.create('logic-receiver', {}, { id: 'receiver', targetKind: 'object' }),
                invalid
            ]
        }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    assert.equal(harness.runtime.dispatchObjectEvent(object.id, 'interact'), true);
    await waitForAsyncWork();
    assert.deepEqual(operations, [{ value: 7 }]);

    const bad = structuredClone(invalid);
    bad.properties.actions[0].args = ['not', 'an', 'object'];
    assert.match(registry.validate(bad, 'object')[0].message, /arguments must be a JSON object/);
    harness.runtime.destroy();
});

test('Trigger actions toggle a target component enabled state', async () => {
    const registry = new ComponentRegistry();
    const operations = [];
    registerReceiver(registry, operations);
    registry.register(createTriggerComponentDefinition());
    const harness = createHarness(registry);
    const receiverObject = {
        id: 'toggle-receiver-object',
        data: { components: [registry.create('logic-receiver', {}, {
            id: 'toggle-receiver', targetKind: 'object'
        })] }
    };
    const triggerObject = {
        id: 'toggle-trigger-object',
        data: { components: [registry.create('trigger', {
            event: 'interact',
            actions: [{
                id: 'toggle-component-action',
                type: 'toggle-component',
                target: {
                    kind: 'component',
                    objectId: receiverObject.id,
                    componentId: 'toggle-receiver'
                }
            }]
        }, { id: 'toggle-trigger', targetKind: 'object' })] }
    };
    harness.entities.set(receiverObject.id, receiverObject);
    harness.entities.set(triggerObject.id, triggerObject);
    harness.runtime.attachObject(receiverObject);
    harness.runtime.attachObject(triggerObject);
    await waitForAsyncWork();

    assert.equal(harness.runtime.dispatchObjectEvent(triggerObject.id, 'interact'), true);
    await waitForAsyncWork();
    assert.equal(receiverObject.data.components[0].enabled, false);

    assert.equal(harness.runtime.dispatchObjectEvent(triggerObject.id, 'interact'), true);
    await waitForAsyncWork();
    assert.equal(receiverObject.data.components[0].enabled, true);
    harness.runtime.destroy();
});

test('wait actions preserve sequence order and abort promptly with their source runtime', async () => {
    const registry = new ComponentRegistry();
    const operations = [];
    registerReceiver(registry, operations);
    registry.register(createTriggerComponentDefinition());
    const harness = createHarness(registry);
    const object = {
        id: 'wait-object',
        data: { components: [
            registry.create('logic-receiver', {}, { id: 'wait-receiver', targetKind: 'object' }),
            registry.create('trigger', {
                actions: [
                    { id: 'wait', type: 'wait', seconds: 0.01 },
                    action('wait-receiver', 'record', { afterWait: true })
                ]
            }, { id: 'wait-trigger', targetKind: 'object' })
        ] }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    harness.runtime.dispatchObjectEvent(object.id, 'interact');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(operations, [{ afterWait: true }]);

    object.data.components[1].properties.actions = [
        { id: 'long-wait', type: 'wait', seconds: 60 },
        action('wait-receiver', 'record', { stale: true })
    ];
    harness.runtime.reconcileObject(object);
    await waitForAsyncWork();
    harness.runtime.dispatchObjectEvent(object.id, 'interact');
    await waitForAsyncWork(1);
    harness.runtime.detachObject(object.id);
    await waitForAsyncWork();
    assert.equal(operations.some((entry) => entry.stale), false);
    harness.runtime.destroy();
});

test('Trigger stops an awaited action sequence when its runtime is removed or updated', async () => {
    const registry = new ComponentRegistry();
    const operations = [];
    const waitReleases = [];
    registry.register({
        type: 'awaited-receiver',
        version: 1,
        displayName: 'Awaited Receiver',
        targets: ['object'],
        defaultProperties: {},
        propertySchema: {},
        actions: {
            wait: {
                displayName: 'Wait',
                async execute() {
                    operations.push('wait-start');
                    await new Promise((resolve) => waitReleases.push(resolve));
                    operations.push('wait-end');
                    return true;
                }
            },
            record: {
                displayName: 'Record',
                execute() {
                    operations.push('record');
                    return true;
                }
            }
        },
        createRuntime: () => ({})
    });
    registry.register(createTriggerComponentDefinition());
    const harness = createHarness(registry);
    const receiverObject = {
        id: 'receiver-object',
        data: { components: [registry.create('awaited-receiver', {}, {
            id: 'awaited-receiver', targetKind: 'object'
        })] }
    };
    const externalAction = (actionName) => ({
        id: `external-${actionName}`,
        type: 'invoke-component-action',
        target: {
            kind: 'component',
            objectId: receiverObject.id,
            componentId: 'awaited-receiver'
        },
        actionName,
        args: {}
    });
    const triggerObject = {
        id: 'awaited-trigger-object',
        data: { components: [registry.create('trigger', {
            event: 'interact',
            actions: [externalAction('wait'), externalAction('record')]
        }, { id: 'awaited-trigger', targetKind: 'object' })] }
    };
    harness.entities.set(receiverObject.id, receiverObject);
    harness.entities.set(triggerObject.id, triggerObject);
    harness.runtime.attachObject(receiverObject);
    harness.runtime.attachObject(triggerObject);
    await waitForAsyncWork();

    assert.equal(harness.runtime.dispatchObjectEvent(triggerObject.id, 'interact'), true);
    await waitForAsyncWork(1);
    assert.deepEqual(operations, ['wait-start']);
    harness.runtime.detachObject(triggerObject.id);
    waitReleases.shift()();
    await waitForAsyncWork();
    assert.deepEqual(operations, ['wait-start', 'wait-end'],
        'the already-awaited action may finish, but the stale next action is cancelled');

    harness.runtime.attachObject(triggerObject);
    await waitForAsyncWork();
    assert.equal(harness.runtime.dispatchObjectEvent(triggerObject.id, 'interact'), true);
    await waitForAsyncWork(1);
    triggerObject.data.components[0].properties.prompt = 'Updated while waiting';
    harness.runtime.reconcileObject(triggerObject);
    await waitForAsyncWork(1);
    waitReleases.shift()();
    await waitForAsyncWork();
    assert.deepEqual(operations, [
        'wait-start', 'wait-end',
        'wait-start', 'wait-end'
    ], 'a configuration generation change also cancels the stale next action');
    harness.runtime.destroy();
});

test('self-targeted messages preserve a space host instead of becoming numeric object targets', () => {
    const registry = new ComponentRegistry();
    const harness = createHarness(registry);
    const calls = [];
    harness.runtime.emitMessage = (...args) => {
        calls.push(args);
        return true;
    };
    const sourceHost = { target: { kind: 'space', id: '7' } };
    assert.equal(harness.runtime.executeTriggerAction(sourceHost, {
        type: 'emit-message',
        target: { kind: 'object', objectId: 'self' },
        message: 'sequence-finished'
    }), true);
    assert.deepEqual(calls[0][0], { kind: 'space', id: '7' });

    assert.equal(harness.runtime.executeTriggerAction(sourceHost, {
        type: 'emit-message',
        target: { kind: 'object', objectId: 'external-object' },
        message: 'notify-object'
    }), true);
    assert.deepEqual(calls[1][0], { kind: 'object', id: 'external-object' });

    assert.equal(harness.runtime.executeTriggerAction(sourceHost, {
        type: 'emit-message',
        target: { kind: 'object', objectId: '7' },
        message: 'same-id-object'
    }), true);
    assert.deepEqual(calls[2][0], { kind: 'object', id: '7' },
        'an explicit object ID is not reinterpreted as the source space');
    harness.runtime.destroy();
});

test('Trigger Volume emits invisible local-player enter and exit events with cooldown', async () => {
    const registry = new ComponentRegistry();
    registry.register(createTriggerVolumeComponentDefinition());
    registry.register(createTriggerComponentDefinition());
    const harness = createHarness(registry);
    const mesh = new THREE.Object3D();
    const object = {
        id: 'volume-object',
        position: mesh.position,
        rotation: mesh.rotation,
        scale: mesh.scale,
        mesh,
        data: {
            components: [
                registry.create('trigger-volume', { cooldown: 1, stayInterval: 0.05 }, {
                    id: 'volume', targetKind: 'object'
                }),
                registry.create('trigger', {
                    event: 'enter',
                    actions: [{
                        id: 'enter-message', type: 'emit-message',
                        target: { kind: 'object', objectId: 'self' }, message: 'entered'
                    }]
                }, { id: 'enter-trigger', targetKind: 'object' }),
                registry.create('trigger', {
                    event: 'stay',
                    actions: [{
                        id: 'stay-message', type: 'emit-message',
                        target: { kind: 'object', objectId: 'self' }, message: 'stayed'
                    }]
                }, { id: 'stay-trigger', targetKind: 'object' }),
                registry.create('trigger', {
                    event: 'exit',
                    actions: [{
                        id: 'exit-message', type: 'emit-message',
                        target: { kind: 'object', objectId: 'self' }, message: 'exited'
                    }]
                }, { id: 'exit-trigger', targetKind: 'object' })
            ]
        }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    harness.runtime.update(0.1);
    harness.pose.position.x = 0;
    harness.pose.position.y = 1;
    harness.runtime.update(0.1);
    harness.runtime.update(0.1);
    await waitForAsyncWork();
    harness.pose.position.x = 20;
    harness.runtime.update(0.1);
    await waitForAsyncWork();
    harness.pose.position.x = 0;
    harness.runtime.update(0.1);
    await waitForAsyncWork();

    const messages = harness.emitted
        .filter((entry) => entry.name === 'component:message')
        .map((entry) => entry.payload.name);
    assert.deepEqual(messages, ['entered', 'stayed', 'exited']);
    assert.equal(mesh.children.length, 0, 'the volume creates no visible or raycastable helper');

    let volume = object.data.components.find((component) => component.id === 'volume');
    volume.properties.showVolume = true;
    harness.runtime.reconcileObject(object);
    await waitForAsyncWork();
    const boxGizmo = mesh.children.find((child) => child.userData.componentGizmo === true);
    assert.ok(boxGizmo);
    assert.equal(boxGizmo.userData.entityId, undefined, 'the helper never becomes a selection hit');
    assert.deepEqual(boxGizmo.position.toArray(), [0, 1, 0]);
    volume = object.data.components.find((component) => component.id === 'volume');
    volume.properties.shape = 'sphere';
    harness.runtime.reconcileObject(object);
    await waitForAsyncWork();
    const sphereGizmo = mesh.children.find((child) => child.userData.componentGizmo === true);
    assert.ok(sphereGizmo);
    assert.notEqual(sphereGizmo, boxGizmo);
    assert.equal(boxGizmo.parent, null, 'shape edits dispose the prior helper');
    volume = object.data.components.find((component) => component.id === 'volume');
    volume.properties.showVolume = false;
    harness.runtime.reconcileObject(object);
    await waitForAsyncWork();
    assert.equal(mesh.children.length, 0);

    harness.pose.position.x = 20;
    harness.runtime.update(1);
    harness.pose.position.x = 0;
    harness.runtime.update(0.1);
    await waitForAsyncWork();
    assert.equal(harness.emitted.filter((entry) =>
        entry.name === 'component:message' && entry.payload.name === 'entered').length, 2);
    harness.runtime.destroy();
});

test('Timer / Sequence preserves action order, blocks action cycles, and clears delayed work', async () => {
    const registry = new ComponentRegistry();
    const operations = [];
    registerReceiver(registry, operations);
    registry.register(createTimerSequenceComponentDefinition());
    const harness = createHarness(registry);
    const object = {
        id: 'timer-object',
        data: {
            components: [
                registry.create('logic-receiver', {}, { id: 'receiver', targetKind: 'object' }),
                registry.create('timer-sequence', {
                    actions: [
                        action('receiver', 'record', { step: 1 }),
                        action('receiver', 'record', { step: 2 })
                    ]
                }, { id: 'timer', targetKind: 'object' }),
                registry.create('timer-sequence', {
                    actions: [action('cycle-timer', 'fire')]
                }, { id: 'cycle-timer', targetKind: 'object' }),
                registry.create('timer-sequence', {
                    delay: 0.1,
                    autostart: true,
                    actions: [action('receiver', 'record', { delayed: true })]
                }, { id: 'delayed-timer', targetKind: 'object' }),
                registry.create('timer-sequence', {
                    delay: 0.005,
                    actions: [action('receiver', 'record', { freshTrace: true })]
                }, { id: 'fresh-trace-timer', targetKind: 'object' })
            ]
        }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    assert.deepEqual(await Promise.all([
        harness.runtime.invokeComponentAction('timer', 'fire'),
        harness.runtime.invokeComponentAction('timer', 'fire')
    ]), [true, true]);
    await harness.runtime.invokeComponentAction('cycle-timer', 'fire');
    assert.deepEqual(operations, [
        { step: 1 }, { step: 2 },
        { step: 1 }, { step: 2 }
    ], 'concurrent fire requests run as two ordered sequences');
    assert.equal(harness.emitted.some((entry) =>
        entry.name === 'component:action-blocked' && entry.payload.reason === 'cycle'), true);

    assert.equal(harness.runtime.invokeComponentAction(
        'fresh-trace-timer',
        'start',
        {},
        { _componentActionTrace: ['receiver\nrecord'] }
    ), true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(operations.some((entry) => entry.freshTrace), true,
        'a scheduled run starts a fresh trace after its wall-clock boundary');

    harness.runtime.detachObject(object.id);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(operations.some((entry) => entry.delayed), false);
    harness.runtime.destroy();
});

test('State Machine keeps state transient and runs conditional transitions and state actions', async () => {
    const registry = new ComponentRegistry();
    const operations = [];
    registerReceiver(registry, operations);
    registry.register(createStateMachineComponentDefinition());
    const harness = createHarness(registry);
    const object = {
        id: 'state-object',
        data: {
            components: [
                registry.create('logic-receiver', {}, { id: 'receiver', targetKind: 'object' }),
                registry.create('state-machine', {
                    initialState: 'closed',
                    states: [
                        { name: 'closed', onEnter: [], onExit: [] },
                        { name: 'open', onEnter: [action('receiver', 'record', { state: 'open' })], onExit: [] }
                    ],
                    variables: { unlocked: false },
                    transitions: [{
                        event: 'open', from: 'closed', to: 'open',
                        conditions: [{ variable: 'unlocked', operator: 'equals', value: true }],
                        actions: []
                    }]
                }, { id: 'machine', targetKind: 'object' })
            ]
        }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    assert.equal(await harness.runtime.invokeComponentAction('machine', 'trigger', { event: 'open' }), false);
    assert.equal(await harness.runtime.invokeComponentAction(
        'machine', 'set-variable', { name: 'unlocked', value: true }), true);
    assert.equal(await harness.runtime.invokeComponentAction('machine', 'trigger', { event: 'open' }), true);
    assert.deepEqual(operations, [{ state: 'open' }]);
    assert.equal(object.data.components[1].properties.currentState, undefined,
        'runtime state is not written into serialized component properties');
    assert.equal(harness.emitted.find((entry) => entry.name === 'component:state-changed')?.payload.state, 'open');
    harness.runtime.destroy();
});

test('State Machine queues a chained trigger authored by the entered state', async () => {
    const registry = new ComponentRegistry();
    registry.register(createStateMachineComponentDefinition());
    const harness = createHarness(registry);
    const object = {
        id: 'chained-state-object',
        data: {
            components: [registry.create('state-machine', {
                initialState: 'a',
                states: [
                    { name: 'a', onEnter: [], onExit: [] },
                    {
                        name: 'b',
                        onEnter: [action('chained-machine', 'trigger', { event: 'to-c' })],
                        onExit: []
                    },
                    { name: 'c', onEnter: [], onExit: [] }
                ],
                transitions: [
                    { event: 'to-b', from: 'a', to: 'b', conditions: [], actions: [] },
                    { event: 'to-c', from: 'b', to: 'c', conditions: [], actions: [] }
                ]
            }, { id: 'chained-machine', targetKind: 'object' })]
        }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    assert.equal(await harness.runtime.invokeComponentAction(
        'chained-machine', 'trigger', { event: 'to-b' }), true);
    await waitForAsyncWork();

    assert.equal(harness.runtime.getRecord('chained-machine').runtime.currentState, 'c');
    assert.deepEqual(harness.emitted.filter((entry) =>
        entry.name === 'component:state-changed').map((entry) => entry.payload.state), ['b', 'c']);
    assert.equal(harness.emitted.some((entry) =>
        entry.name === 'component:action-blocked'), false);
    harness.runtime.destroy();
});

test('State Machine configuration updates abort an active wait and its stale action tail', async () => {
    const registry = new ComponentRegistry();
    const operations = [];
    registerReceiver(registry, operations);
    registry.register(createStateMachineComponentDefinition());
    const harness = createHarness(registry);
    const object = {
        id: 'updated-state-object',
        data: { components: [
            registry.create('logic-receiver', {}, {
                id: 'updated-state-receiver', targetKind: 'object'
            }),
            registry.create('state-machine', {
                initialState: 'idle',
                states: [
                    { name: 'idle', onEnter: [], onExit: [] },
                    {
                        name: 'waiting',
                        onEnter: [
                            { id: 'long-state-wait', type: 'wait', seconds: 60 },
                            action('updated-state-receiver', 'record', { stale: true })
                        ],
                        onExit: []
                    }
                ],
                variables: {},
                transitions: [{
                    event: 'go', from: 'idle', to: 'waiting', conditions: [], actions: []
                }]
            }, { id: 'updated-state-machine', targetKind: 'object' })
        ] }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    const transition = harness.runtime.invokeComponentAction(
        'updated-state-machine', 'trigger', { event: 'go' });
    await waitForAsyncWork(1);
    assert.equal(harness.runtime.getRecord('updated-state-machine').runtime.currentState, 'waiting');

    assert.equal(harness.runtime.module.api.setComponentProperty(
        { kind: 'object', id: object.id },
        'updated-state-machine',
        'states',
        [
            { name: 'idle', onEnter: [], onExit: [] },
            { name: 'waiting', onEnter: [], onExit: [] }
        ]
    ), true);
    assert.equal(await transition, false, 'the active transition settles as soon as its wait is aborted');
    await waitForAsyncWork();

    const record = harness.runtime.getRecord('updated-state-machine');
    assert.equal(record.runtime.currentState, 'idle');
    assert.equal(record.status.state, 'ready');
    assert.deepEqual(operations, [], 'actions after the cancelled wait never run');
    harness.runtime.destroy();
});

test('State Machine serializes overlapping transitions and normalizes authored names at runtime', async () => {
    const registry = new ComponentRegistry();
    const operations = [];
    registry.register({
        type: 'async-logic-receiver',
        version: 1,
        displayName: 'Async Logic Receiver',
        targets: ['object'],
        defaultProperties: {},
        propertySchema: {},
        actions: {
            record: {
                displayName: 'Record',
                async execute(_runtime, args) {
                    operations.push(`${args.name}:start`);
                    await new Promise((resolve) => setTimeout(resolve, args.delay || 0));
                    operations.push(`${args.name}:end`);
                    return true;
                }
            }
        },
        createRuntime: () => ({})
    });
    registry.register(createStateMachineComponentDefinition());
    const record = (name, delay = 0) => action('async-receiver', 'record', { name, delay });
    const harness = createHarness(registry);
    const object = {
        id: 'serialized-state-object',
        data: {
            components: [
                registry.create('async-logic-receiver', {}, {
                    id: 'async-receiver', targetKind: 'object'
                }),
                registry.create('state-machine', {
                    initialState: 'idle',
                    states: [
                        { name: 'idle', onEnter: [], onExit: [record('exit-idle', 5)] },
                        {
                            name: 'first',
                            onEnter: [record('enter-first', 10)],
                            onExit: [record('exit-first')]
                        },
                        { name: 'second', onEnter: [record('enter-second')], onExit: [] }
                    ],
                    variables: { unlocked: true },
                    transitions: [{
                        event: 'rewind',
                        from: ' second ',
                        to: 'first',
                        conditions: [{
                            variable: ' unlocked ', operator: 'equals', value: true
                        }],
                        actions: []
                    }]
                }, { id: 'serialized-machine', targetKind: 'object' })
            ]
        }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    const first = harness.runtime.invokeComponentAction(
        'serialized-machine', 'set-state', { state: 'first' });
    const second = harness.runtime.invokeComponentAction(
        'serialized-machine', 'set-state', { state: 'second' });
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    assert.deepEqual(operations, [
        'exit-idle:start', 'exit-idle:end',
        'enter-first:start', 'enter-first:end',
        'exit-first:start', 'exit-first:end',
        'enter-second:start', 'enter-second:end'
    ]);
    assert.equal(harness.runtime.getRecord('serialized-machine').runtime.currentState, 'second');

    assert.equal(await harness.runtime.invokeComponentAction(
        'serialized-machine', 'trigger', { event: 'rewind' }), true);
    assert.equal(harness.runtime.getRecord('serialized-machine').runtime.currentState, 'first');
    harness.runtime.destroy();
});

test('shared Transform Animator advances by monotonic wall time rather than a stalled frame delta', async (t) => {
    let monotonic = 1_000;
    t.mock.method(globalThis.performance, 'now', () => monotonic);
    const mesh = new THREE.Object3D();
    const object = {
        id: 'wall-clock-transform',
        position: mesh.position,
        rotation: mesh.rotation,
        scale: mesh.scale,
        mesh,
        data: {
            position: { x: 0, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0 },
            scale: { x: 1, y: 1, z: 1 }
        }
    };
    const component = {
        id: 'wall-clock-transform-component',
        properties: {
            transformMode: 'relative',
            positionX: 10, positionY: 0, positionZ: 0,
            rotationX: 0, rotationY: 0, rotationZ: 0,
            scaleX: 1, scaleY: 1, scaleZ: 1,
            duration: 1, easing: 'linear', loop: true, pingPong: false,
            autoplay: true, syncPlayback: true, waypoints: [], onComplete: []
        }
    };
    const context = {
        object,
        component,
        target: { kind: 'object', id: object.id },
        host: { target: { kind: 'object', id: object.id } },
        manager: { executeTriggerAction: () => true, emitMessage: () => true },
        getComponent: () => component,
        setStatus() {},
        replication: {
            isEnabled: () => true,
            isShared: () => true,
            isAuthority: () => true,
            publishBaseline: async () => true
        },
        grid: { modules: {
            get(id) {
                if (id === 'core.spaces') {
                    return { api: {
                        getContext: () => ({ type: 'personal' }),
                        commitEntityTransform: () => true
                    } };
                }
                if (id === 'core.network') {
                    return { api: {
                        getNetworkTime: () => 10_000,
                        getClockDiagnostics: () => ({
                            synchronized: true,
                            clockId: 'clock-transform'
                        })
                    } };
                }
                return null;
            },
            emit() {}
        } }
    };
    const runtime = new TransformAnimatorComponentRuntime(context);
    runtime.start();
    await runtime.onReplicationRegistered();

    runtime.updateFrame(999);
    assert.equal(object.position.x, 0,
        'a synthetic scheduler delta cannot jump synchronized playback');
    monotonic += 500;
    runtime.updateFrame(0);
    assert.equal(object.position.x, 5);
    runtime.destroy();
});

test('Transform Animator rolls back a failed prediction before its first baseline', async () => {
    const mesh = new THREE.Object3D();
    const object = {
        id: 'failed-transform-prediction',
        position: mesh.position,
        rotation: mesh.rotation,
        scale: mesh.scale,
        mesh,
        data: {
            position: { x: 0, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0 },
            scale: { x: 1, y: 1, z: 1 }
        }
    };
    const component = {
        id: 'failed-transform-prediction-component',
        properties: {
            transformMode: 'relative',
            positionX: 10, positionY: 0, positionZ: 0,
            rotationX: 0, rotationY: 0, rotationZ: 0,
            scaleX: 1, scaleY: 1, scaleZ: 1,
            duration: 1, easing: 'linear', loop: true, pingPong: false,
            autoplay: false, syncPlayback: true, waypoints: [], onComplete: []
        }
    };
    const context = {
        object,
        component,
        target: { kind: 'object', id: object.id },
        host: { target: { kind: 'object', id: object.id } },
        manager: { executeTriggerAction: () => true, emitMessage: () => true },
        getComponent: () => component,
        setStatus() {},
        replication: {
            isEnabled: () => true,
            isShared: () => true,
            isAuthority: () => false
        },
        grid: { modules: {
            get(id) {
                if (id === 'core.spaces') {
                    return { api: { getContext: () => ({ type: 'visiting' }) } };
                }
                return null;
            },
            emit() {}
        } }
    };
    const runtime = new TransformAnimatorComponentRuntime(context);
    runtime.start();
    await runtime.onReplicationRegistered();

    const predicted = await runtime.predictReplicatedCommand('play');
    assert.equal(predicted.accepted, true);
    assert.equal(runtime.playing, true);

    assert.equal(runtime.reconcileReplicatedPrediction(
        { value: predicted },
        { accepted: false, authoritativeState: null }
    ), true);
    assert.equal(runtime.playing, false);
    assert.equal(runtime.progress, 0);
    assert.equal(object.position.x, 0);
    runtime.destroy();
});

test('Transform Animator updates locally per frame and commits only at deliberate endpoints', async () => {
    const registry = new ComponentRegistry();
    registry.register(createTransformAnimatorComponentDefinition());
    const harness = createHarness(registry);
    const mesh = new THREE.Object3D();
    mesh.position.set(2, 3, 4);
    const object = {
        id: 'animated-object',
        position: mesh.position.clone(),
        rotation: mesh.rotation.clone(),
        scale: mesh.scale.clone(),
        mesh,
        data: {
            components: [registry.create('transform-animator', {
                autoplay: true,
                duration: 2,
                easing: 'linear',
                positionX: 10,
                rotationY: 90,
                scaleX: 2
            }, { id: 'animator', targetKind: 'object' })]
        }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    harness.runtime.update(1);
    assert.equal(object.position.x, 7);
    assert.equal(harness.commits.length, 0, 'animation frames do not persist or broadcast transforms');
    const midAnimationSnapshot = new SpaceManager(harness.grid)._serializeEntity(object);
    assert.deepEqual(midAnimationSnapshot.data.position, { x: 2, y: 3, z: 4 });
    assert.deepEqual(midAnimationSnapshot.data.rotation, { x: 0, y: 0, z: 0 });
    assert.deepEqual(midAnimationSnapshot.data.scale, { x: 1, y: 1, z: 1 },
        'an unrelated space save serializes the authored base, not the presentation frame');
    harness.runtime.update(1);
    assert.equal(object.position.x, 12);
    assert.ok(Math.abs(object.rotation.y - Math.PI / 2) < 1e-9);
    assert.equal(object.scale.x, 2);
    assert.deepEqual(harness.commits, [],
        'an automatic relative endpoint stays local so reload cannot accumulate its offset');

    harness.runtime.detachObject(object.id);
    assert.deepEqual(object.position.toArray(), [2, 3, 4],
        'runtime teardown restores the persisted base after an automatic endpoint');
    harness.runtime.attachObject(object);
    await waitForAsyncWork();
    harness.runtime.update(2);
    assert.deepEqual(object.position.toArray(), [12, 3, 4],
        'autoplay begins from the same base when the runtime is recreated');
    assert.deepEqual(harness.commits, []);

    assert.equal(harness.runtime.invokeComponentAction('animator', 'reset'), true);
    assert.deepEqual(object.position.toArray(), [2, 3, 4]);
    assert.deepEqual(harness.commits, ['animated-object']);
    assert.equal(harness.runtime.invokeComponentAction('animator', 'finish'), true);
    assert.deepEqual(object.position.toArray(), [12, 3, 4]);
    assert.deepEqual(harness.commits, ['animated-object', 'animated-object'],
        'explicit finish is a deliberate persistence boundary');
    harness.runtime.destroy();
});

test('Transform Animator toggle starts at base, reverses mid-flight, and survives runtime recreation', async () => {
    const registry = new ComponentRegistry();
    registry.register(createTransformAnimatorComponentDefinition());
    const harness = createHarness(registry);
    const mesh = new THREE.Object3D();
    const object = { id: 'temple-hinge', position: mesh.position.clone(), rotation: mesh.rotation.clone(), scale: mesh.scale.clone(), mesh,
        data: { components: [registry.create('transform-animator', {
            duration: 1, easing: 'linear', rotationY: 90, autoplay: false, syncPlayback: false
        }, { id: 'temple-hinge-motion', targetKind: 'object' })] } };
    harness.entities.set(object.id, object); harness.runtime.attachObject(object);
    await waitForAsyncWork();
    assert.equal(harness.runtime.invokeComponentAction('temple-hinge-motion', 'toggle'), true);
    assert.equal(object.rotation.y, 0, 'the first use does not jump to the far endpoint');
    harness.runtime.update(0.4); const halfway = object.rotation.y;
    assert.ok(Math.abs(halfway - Math.PI * 0.2) < 1e-9);
    harness.runtime.invokeComponentAction('temple-hinge-motion', 'toggle');
    assert.equal(object.rotation.y, halfway, 'mid-flight reversal starts from the same pose');
    harness.runtime.update(0.4); assert.ok(Math.abs(object.rotation.y) < 1e-9);
    harness.runtime.invokeComponentAction('temple-hinge-motion', 'toggle');
    harness.runtime.update(1); assert.ok(Math.abs(object.rotation.y - Math.PI / 2) < 1e-9);
    harness.runtime.invokeComponentAction('temple-hinge-motion', 'toggle');
    harness.runtime.update(1); assert.ok(Math.abs(object.rotation.y) < 1e-9);
    harness.runtime.detachObject(object.id); harness.runtime.attachObject(object); await waitForAsyncWork();
    harness.runtime.invokeComponentAction('temple-hinge-motion', 'toggle');
    harness.runtime.update(1); assert.ok(Math.abs(object.rotation.y - Math.PI / 2) < 1e-9);
    assert.deepEqual(harness.commits, [], 'toggle animation does not persist per-frame transforms');
    harness.runtime.destroy();
});

test('Transform Animator relative scale, rotation, and position do not compound across restart snapshots', async () => {
    const registry = new ComponentRegistry();
    registry.register(createTransformAnimatorComponentDefinition());
    const component = registry.create('transform-animator', {
        autoplay: true,
        duration: 1,
        easing: 'linear',
        positionX: 5,
        positionY: -2,
        positionZ: 3,
        rotationX: 10,
        rotationY: 20,
        rotationZ: 30,
        scaleX: 1.5,
        scaleY: 2,
        scaleZ: 0.5
    }, { id: 'stable-animator', targetKind: 'object' });

    const run = async (savedData) => {
        const harness = createHarness(registry);
        const mesh = new THREE.Object3D();
        mesh.position.set(savedData.position.x, savedData.position.y, savedData.position.z);
        mesh.rotation.set(savedData.rotation.x, savedData.rotation.y, savedData.rotation.z);
        mesh.scale.set(savedData.scale.x, savedData.scale.y, savedData.scale.z);
        const object = {
            id: 'stable-object',
            position: mesh.position.clone(),
            rotation: mesh.rotation.clone(),
            scale: mesh.scale.clone(),
            mesh,
            data: {
                ...structuredClone(savedData),
                components: [structuredClone(component)]
            }
        };
        harness.entities.set(object.id, object);
        harness.runtime.attachObject(object);
        await waitForAsyncWork();
        harness.runtime.update(1);
        const endpoint = {
            position: object.position.toArray(),
            rotation: [object.rotation.x, object.rotation.y, object.rotation.z],
            scale: object.scale.toArray()
        };
        const snapshot = new SpaceManager(harness.grid)._serializeEntity(object).data;
        harness.runtime.destroy();
        return { endpoint, snapshot };
    };

    const authored = {
        position: { x: 10, y: 20, z: 30 },
        rotation: { x: 0.1, y: 0.2, z: 0.3 },
        scale: { x: 2, y: 3, z: 4 }
    };
    const first = await run(authored);
    const second = await run(first.snapshot);
    assert.deepEqual(second.snapshot.position, authored.position);
    assert.deepEqual(second.snapshot.rotation, authored.rotation);
    assert.deepEqual(second.snapshot.scale, authored.scale);
    assert.deepEqual(second.endpoint, first.endpoint,
        'the same authored transform produces the same endpoint after every restart');
});

test('Transform Animator ping-pong rebounds at both ends and teardown preserves later edits', async () => {
    const registry = new ComponentRegistry();
    registry.register(createTransformAnimatorComponentDefinition());
    assert.equal(registry.get('transform-animator').allowMultiple, false,
        'full-transform writers are single-instance until blending is defined');
    const harness = createHarness(registry);
    const mesh = new THREE.Object3D();
    const object = {
        id: 'ping-pong-object',
        position: mesh.position.clone(),
        rotation: mesh.rotation.clone(),
        scale: mesh.scale.clone(),
        mesh,
        data: {
            position: { x: 0, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0 },
            scale: { x: 1, y: 1, z: 1 },
            components: [registry.create('transform-animator', {
                autoplay: true,
                duration: 1,
                easing: 'linear',
                positionX: 10,
                loop: true,
                pingPong: true
            }, { id: 'ping-pong-animator', targetKind: 'object' })]
        }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    harness.runtime.update(1.25);
    assert.equal(object.position.x, 7.5, 'upper endpoint reflects into the return leg');
    harness.runtime.update(1);
    assert.equal(object.position.x, 2.5, 'lower endpoint reflects back into the forward leg');
    harness.runtime.update(0.1);
    assert.ok(Math.abs(object.position.x - 3.5) < 1e-9,
        'the animation keeps moving after its lower bounce');

    object.position.set(42, 7, -3);
    object.mesh.position.copy(object.position);
    object.data.components[0].properties.duration = 2;
    harness.runtime.reconcileObject(object);
    await waitForAsyncWork();
    assert.deepEqual(object.position.toArray(), [42, 7, -3],
        'editing animator properties rebases instead of restoring a stale transform');
    harness.runtime.destroy();
    assert.deepEqual(object.position.toArray(), [42, 7, -3],
        'component teardown does not overwrite a later authored transform');
});

test('Transform Animator adopts a manually committed transform as its persistent base', async () => {
    const registry = new ComponentRegistry();
    registry.register(createTransformAnimatorComponentDefinition());
    const harness = createHarness(registry);
    const mesh = new THREE.Object3D();
    const object = {
        id: 'manually-moved-animator',
        position: mesh.position.clone(),
        rotation: mesh.rotation.clone(),
        scale: mesh.scale.clone(),
        mesh,
        data: {
            position: { x: 0, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0 },
            scale: { x: 1, y: 1, z: 1 },
            components: [registry.create('transform-animator', {
                autoplay: true,
                duration: 1,
                easing: 'linear',
                positionX: 10
            }, { id: 'manual-animator', targetKind: 'object' })]
        }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();
    harness.runtime.update(0.5);
    assert.equal(object.position.x, 5);

    object.position.set(42, 7, -3);
    object.mesh.position.copy(object.position);
    const spaces = new SpaceManager(harness.runtime.grid);
    spaces.activeLayer = 0;
    spaces.layerEntities.set(0, new Set([object.id]));
    spaces._schedulePersist = () => {};
    spaces.commitEntityTransform(object.id);

    assert.deepEqual(object.data.position, { x: 42, y: 7, z: -3 });
    assert.deepEqual(spaces._serializeEntity(object).data.position, { x: 42, y: 7, z: -3 });
    harness.runtime.update(0.5);
    assert.equal(object.position.x, 47, 'animation continues from the new authored base');
    assert.deepEqual(spaces._serializeEntity(object).data.position, { x: 42, y: 7, z: -3 },
        'later presentation frames do not replace the manual base');

    harness.runtime.detachObject(object.id);
    assert.deepEqual(object.position.toArray(), [42, 7, -3]);
    harness.runtime.destroy();
});

// Moving an object updates its live transform and the saved snapshot, never the
// spawn-time copy left in entity.data, so these fixtures keep that copy stale.
function createMovedAnimatorObject(registry, id, properties) {
    const mesh = new THREE.Object3D();
    mesh.position.set(3, 2, -1);
    mesh.rotation.set(0.1, 0.7, -0.2);
    mesh.scale.set(2, 3, 0.5);
    return {
        id,
        position: mesh.position.clone(),
        rotation: mesh.rotation.clone(),
        scale: mesh.scale.clone(),
        mesh,
        data: {
            position: { x: 0, y: 0.5, z: 0 },
            rotation: { x: 0, y: 0, z: 0 },
            scale: { x: 1, y: 1, z: 1 },
            components: [registry.create('transform-animator', properties, {
                id: `${id}-animator`, targetKind: 'object'
            })]
        }
    };
}

const MOVED_POSE = {
    position: { x: 3, y: 2, z: -1 },
    rotation: { x: 0.1, y: 0.7, z: -0.2 },
    scale: { x: 2, y: 3, z: 0.5 }
};

function assertPose(actual, expected, message) {
    for (const channel of ['position', 'rotation', 'scale']) {
        for (const axis of ['x', 'y', 'z']) {
            assert.ok(Math.abs(actual[channel][axis] - expected[channel][axis]) < 1e-9,
                `${message}: ${channel}.${axis} is ${actual[channel][axis]}, expected ${expected[channel][axis]}`);
        }
    }
}

test('adding a Transform Animator keeps a moved, rotated and scaled object where it is', async () => {
    const registry = new ComponentRegistry();
    registry.register(createTransformAnimatorComponentDefinition());
    const harness = createHarness(registry);
    const object = createMovedAnimatorObject(registry, 'moved-then-animated', {
        duration: 1, easing: 'linear', positionX: 10, syncPlayback: false
    });
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();
    const spaces = new SpaceManager(harness.grid);
    assertPose(spaces._serializeEntity(object).data, MOVED_POSE,
        'saving after the component is added keeps the current pose');

    assert.equal(harness.runtime.invokeComponentAction('moved-then-animated-animator', 'play'), true);
    harness.runtime.update(0);
    assertPose(object, MOVED_POSE, 'the first animation frame starts at the current pose');
    assertPose(object.mesh, MOVED_POSE, 'the rendered object does not jump');
    harness.runtime.update(0.5);
    assertPose(object, { ...MOVED_POSE, position: { x: 8, y: 2, z: -1 } },
        'the relative target is measured from the current pose');

    harness.runtime.detachObject(object.id);
    assertPose(object, MOVED_POSE, 'removing the component returns to the current pose');
    harness.runtime.destroy();
});

test('Transform Animator keeps a moved base when its runtime restarts or its save reloads mid-animation', async () => {
    const registry = new ComponentRegistry();
    registry.register(createTransformAnimatorComponentDefinition());
    const harness = createHarness(registry);
    const object = createMovedAnimatorObject(registry, 'moved-restart', {
        autoplay: true, duration: 1, easing: 'linear', positionX: 10, rotationY: 90, scaleX: 2
    });
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();
    harness.runtime.update(0.5);
    assert.ok(Math.abs(object.position.x - 8) < 1e-9);
    const spaces = new SpaceManager(harness.grid);
    const saved = spaces._serializeEntity(object).data;
    assertPose(saved, MOVED_POSE, 'a save during the animation stores the authored pose');

    harness.runtime.detachObject(object.id);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();
    assertPose(spaces._serializeEntity(object).data, MOVED_POSE, 'a restarted runtime keeps the base');
    harness.runtime.destroy();

    const reloaded = createHarness(registry);
    const restored = new Entity('moved-restart', 'core:cube', structuredClone(saved), null);
    restored.mesh = new THREE.Object3D();
    reloaded.entities.set(restored.id, restored);
    reloaded.runtime.attachObject(restored);
    await waitForAsyncWork();
    reloaded.runtime.update(0.5);
    assert.ok(Math.abs(restored.position.x - 8) < 1e-9, 'the offset does not accumulate over a reload');
    reloaded.runtime.detachObject(restored.id);
    assertPose(restored, MOVED_POSE, 'the reloaded object returns to its authored pose');
    reloaded.runtime.destroy();
});

test('Transform Animator takes its base from the authored pose while another writer is presenting', async () => {
    const registry = new ComponentRegistry();
    registry.register(createTransformAnimatorComponentDefinition());
    const harness = createHarness(registry);
    const object = createMovedAnimatorObject(registry, 'already-presented', {
        duration: 1, easing: 'linear', positionX: 10, syncPlayback: false
    });
    // A behavior, physics body, or gesture preview pins the authored pose and
    // then moves the live object; that transient frame must not become a base.
    const otherWriter = {};
    setEntityPersistenceTransform(object, otherWriter, MOVED_POSE);
    object.position.set(50, 60, 70);
    object.mesh.position.copy(object.position);
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    assert.equal(harness.runtime.invokeComponentAction('already-presented-animator', 'reset'), true);
    assertPose(object, MOVED_POSE, 'reset returns to the authored pose, not the presented frame');
    clearEntityPersistenceTransform(object, otherWriter);
    assertPose(new SpaceManager(harness.grid)._serializeEntity(object).data, MOVED_POSE,
        'the authored pose survives the other writer finishing');
    harness.runtime.destroy();
});

test('Transform Animator follows ordered waypoints and emits completion actions and messages', async () => {
    const registry = new ComponentRegistry();
    const operations = [];
    registerReceiver(registry, operations);
    registry.register(createTransformAnimatorComponentDefinition());
    const harness = createHarness(registry);
    const mesh = new THREE.Object3D();
    const object = {
        id: 'waypoint-object',
        position: mesh.position.clone(),
        rotation: mesh.rotation.clone(),
        scale: mesh.scale.clone(),
        mesh,
        data: { components: [
            registry.create('logic-receiver', {}, { id: 'waypoint-receiver', targetKind: 'object' }),
            registry.create('transform-animator', {
                autoplay: true,
                transformMode: 'relative',
                waypoints: [
                    {
                        position: { x: 2, y: 0, z: 0 },
                        rotation: { x: 0, y: 0, z: 0 },
                        scale: { x: 1, y: 1, z: 1 },
                        duration: 1,
                        easing: 'linear'
                    },
                    {
                        position: { x: 2, y: 2, z: 0 },
                        rotation: { x: 0, y: 90, z: 0 },
                        scale: { x: 2, y: 2, z: 2 },
                        duration: 1,
                        easing: 'linear'
                    }
                ],
                onComplete: [action('waypoint-receiver', 'record', { completed: true })]
            }, { id: 'waypoint-animator', targetKind: 'object' })
        ] }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    harness.runtime.update(1);
    assert.deepEqual(object.position.toArray(), [2, 0, 0]);
    harness.runtime.update(0.5);
    assert.deepEqual(object.position.toArray(), [2, 1, 0]);
    harness.runtime.update(0.5);
    await waitForAsyncWork();
    assert.deepEqual(object.position.toArray(), [2, 2, 0]);
    assert.deepEqual(operations, [{ completed: true }]);
    assert.equal(harness.emitted.some((entry) =>
        entry.name === 'component:transform-animation-complete'), true);
    assert.equal(harness.emitted.some((entry) =>
        entry.name === 'component:message'
        && entry.payload.name === 'transform-animation-complete'), true);
    harness.runtime.destroy();
});

test('overlaid Transform Animator renders without inactive-layer completion effects', async () => {
    const registry = new ComponentRegistry();
    const operations = [];
    registerReceiver(registry, operations);
    registry.register(createTransformAnimatorComponentDefinition());
    const harness = createHarness(registry);
    const mesh = new THREE.Object3D();
    const object = {
        id: 'overlay-waypoint-object',
        position: mesh.position.clone(),
        rotation: mesh.rotation.clone(),
        scale: mesh.scale.clone(),
        mesh,
        data: { components: [
            registry.create('logic-receiver', {}, {
                id: 'overlay-waypoint-receiver',
                targetKind: 'object'
            }),
            registry.create('transform-animator', {
                autoplay: true,
                transformMode: 'relative',
                positionX: 4,
                duration: 1,
                easing: 'linear',
                onComplete: [action(
                    'overlay-waypoint-receiver',
                    'record',
                    { completed: true }
                )]
            }, { id: 'overlay-waypoint-animator', targetKind: 'object' })
        ] }
    };
    harness.layers.active = 2;
    harness.layers.visible.add(1);
    harness.layers.entities.set(object.id, 1);
    harness.layers.loadedEntities = new Set([object.id]);
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    const record = harness.runtime.getRecord('overlay-waypoint-animator');
    assert.ok(record?.runtime, 'visible-scoped animator is live for an overlaid layer');
    assert.equal(record.runtime._mayRunCompletionActions(), false);
    record.runtime.updateFrame(1);
    await waitForAsyncWork();
    assert.deepEqual(object.position.toArray(), [4, 0, 0]);
    assert.deepEqual(operations, []);
    assert.equal(harness.emitted.some((entry) =>
        entry.name === 'component:transform-animation-complete'), false);
    assert.equal(harness.emitted.some((entry) =>
        entry.name === 'component:message'
        && entry.payload.name === 'transform-animation-complete'), false);

    harness.layers.active = 1;
    harness.runtime.syncLoadedObjects();
    await waitForAsyncWork();
    assert.equal(record.runtime._mayRunCompletionActions(), true);
    record.runtime.play();
    record.runtime.updateFrame(1);
    await waitForAsyncWork();
    assert.deepEqual(operations, [{ completed: true }]);
    assert.equal(harness.emitted.some((entry) =>
        entry.name === 'component:transform-animation-complete'), true);
    assert.equal(harness.emitted.some((entry) =>
        entry.name === 'component:message'
        && entry.payload.name === 'transform-animation-complete'), true);
    harness.runtime.destroy();
});

test('Transform Animator aborts an in-flight completion wait when its host becomes overlaid', async () => {
    const registry = new ComponentRegistry();
    registry.register(createTransformAnimatorComponentDefinition());
    const harness = createHarness(registry);
    const mesh = new THREE.Object3D();
    const object = {
        id: 'delayed-transform-overlay',
        position: mesh.position.clone(),
        rotation: mesh.rotation.clone(),
        scale: mesh.scale.clone(),
        mesh,
        data: { components: [
            registry.create('transform-animator', {
                onComplete: [
                    { id: 'wait', type: 'wait', seconds: 60 },
                    {
                        id: 'tail',
                        type: 'emit-message',
                        target: { kind: 'object', objectId: 'self' },
                        message: 'must-not-run'
                    }
                ]
            }, { id: 'delayed-transform-animator', targetKind: 'object' })
        ] }
    };
    harness.layers.active = 1;
    harness.layers.entities.set(object.id, 1);
    harness.layers.loadedEntities = new Set([object.id]);
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    const runtime = harness.runtime.getRecord('delayed-transform-animator').runtime;
    const pending = runtime._emitCompletion('endpoint');
    assert.ok(runtime.completionController,
        'the authored wait is owned by the completion lifecycle');

    harness.layers.active = 2;
    harness.layers.visible.add(1);
    harness.runtime.syncLoadedObjects();
    await pending;
    assert.equal(runtime.completionController, null);
    assert.equal(harness.emitted.some((entry) =>
        entry.name === 'component:message'
        && entry.payload.name === 'must-not-run'), false,
        'the aborted wait cannot resume its action tail from an overlay');
    harness.runtime.destroy();
});

test('starter Spin behavior uses the narrow transform capability and restores authored pose', async () => {
    const registry = new ComponentRegistry();
    registry.register(createBehaviorComponentDefinition());
    const behaviors = new BehaviorRegistry();
    for (const definition of STARTER_BEHAVIORS) behaviors.register(definition, { owner: 'core.components' });
    const harness = createHarness(registry, behaviors);
    const mesh = new THREE.Object3D();
    const object = {
        id: 'spin-object',
        position: mesh.position.clone(),
        rotation: mesh.rotation.clone(),
        scale: mesh.scale.clone(),
        mesh,
        data: { components: [registry.create('behavior', {
            behaviorType: 'spin',
            properties: { axis: 'y', degreesPerSecond: 90 }
        }, { id: 'spin-behavior', targetKind: 'object' })] }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    harness.runtime.update(0.5);
    assert.ok(Math.abs(object.rotation.y - Math.PI / 4) < 1e-9);
    const snapshot = new SpaceManager(harness.grid)._serializeEntity(object);
    assert.equal(snapshot.data.rotation.y, 0, 'presentation rotation does not leak into persistence');
    harness.runtime.detachObject(object.id);
    await waitForAsyncWork();
    assert.equal(object.rotation.y, 0);
    harness.runtime.destroy();
});

test('starter periodic behaviors use one shared phase despite different render deltas', async () => {
    const makePeer = async () => {
        const registry = new ComponentRegistry();
        registry.register(createBehaviorComponentDefinition());
        const behaviors = new BehaviorRegistry();
        for (const definition of STARTER_BEHAVIORS) {
            behaviors.register(definition, { owner: 'core.components' });
        }
        const harness = createHarness(registry, behaviors);
        const mesh = new THREE.Object3D();
        const object = {
            id: `periodic-${Math.random()}`,
            position: mesh.position.clone(),
            rotation: mesh.rotation.clone(),
            scale: mesh.scale.clone(),
            mesh,
            data: { components: [
                registry.create('behavior', {
                    behaviorType: 'spin',
                    properties: { axis: 'y', degreesPerSecond: 30 }
                }, { id: `spin-${Math.random()}`, targetKind: 'object' }),
                registry.create('behavior', {
                    behaviorType: 'hover-bob',
                    properties: {
                        axis: 'y',
                        amplitude: 2,
                        cyclesPerSecond: 0.25,
                        phaseDegrees: 0
                    }
                }, { id: `hover-${Math.random()}`, targetKind: 'object' })
            ] }
        };
        harness.entities.set(object.id, object);
        harness.runtime.attachObject(object);
        await waitForAsyncWork();
        return { harness, object };
    };

    const first = await makePeer();
    const second = await makePeer();
    first.harness.setSharedTime(42.25);
    second.harness.setSharedTime(42.25);
    first.harness.runtime.update(1 / 30);
    second.harness.runtime.update(1 / 144);
    assert.ok(Math.abs(first.object.rotation.y - second.object.rotation.y) < 1e-12);
    assert.ok(Math.abs(first.object.position.y - second.object.position.y) < 1e-12);

    first.harness.setSharedTime(43);
    second.harness.setSharedTime(43);
    first.harness.runtime.update(0);
    second.harness.runtime.update(1);
    assert.ok(Math.abs(first.object.rotation.y - second.object.rotation.y) < 1e-12);
    assert.ok(Math.abs(first.object.position.y - second.object.position.y) < 1e-12);
    first.harness.runtime.destroy();
    second.harness.runtime.destroy();
});

test('multiple presentation behaviors share one authored persistence base', async () => {
    const registry = new ComponentRegistry();
    registry.register(createBehaviorComponentDefinition());
    const behaviors = new BehaviorRegistry();
    for (const definition of STARTER_BEHAVIORS) {
        behaviors.register(definition, { owner: 'core.components' });
    }
    const harness = createHarness(registry, behaviors);
    const mesh = new THREE.Object3D();
    const object = {
        id: 'combined-behavior-object',
        position: mesh.position.clone(),
        rotation: mesh.rotation.clone(),
        scale: mesh.scale.clone(),
        mesh,
        data: { components: [
            registry.create('behavior', {
                behaviorType: 'spin',
                properties: { axis: 'y', degreesPerSecond: 90 }
            }, { id: 'combined-spin', targetKind: 'object' }),
            registry.create('behavior', {
                behaviorType: 'hover-bob',
                properties: {
                    axis: 'y', amplitude: 2, cyclesPerSecond: 0.25, phaseDegrees: 0
                }
            }, { id: 'combined-hover', targetKind: 'object' })
        ] }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    harness.runtime.update(1);
    assert.ok(Math.abs(object.rotation.y - Math.PI / 2) < 1e-9);
    assert.equal(object.position.y, 2);
    const spaces = new SpaceManager(harness.grid);
    let snapshot = spaces._serializeEntity(object).data;
    assert.deepEqual(snapshot.position, { x: 0, y: 0, z: 0 });
    assert.deepEqual(snapshot.rotation, { x: 0, y: 0, z: 0 },
        'a later presentation writer does not replace the shared authored base');

    object.data.components.splice(1, 1);
    harness.runtime.reconcileObject(object);
    await waitForAsyncWork();
    harness.runtime.update(0.5);
    snapshot = spaces._serializeEntity(object).data;
    assert.deepEqual(snapshot.rotation, { x: 0, y: 0, z: 0 },
        'removing one writer keeps the base owned by the remaining writer');

    harness.runtime.detachObject(object.id);
    await waitForAsyncWork();
    assert.deepEqual(object.position.toArray(), [0, 0, 0]);
    assert.deepEqual([object.rotation.x, object.rotation.y, object.rotation.z], [0, 0, 0]);
    harness.runtime.destroy();
});

test('starter Patrol behavior completes a full ping-pong return without reversing twice', async () => {
    const registry = new ComponentRegistry();
    registry.register(createBehaviorComponentDefinition());
    const behaviors = new BehaviorRegistry();
    for (const definition of STARTER_BEHAVIORS) {
        behaviors.register(definition, { owner: 'core.components' });
    }
    const harness = createHarness(registry, behaviors);
    const mesh = new THREE.Object3D();
    const object = {
        id: 'patrol-object',
        position: mesh.position.clone(),
        rotation: mesh.rotation.clone(),
        scale: mesh.scale.clone(),
        mesh,
        data: { components: [registry.create('behavior', {
            behaviorType: 'patrol',
            properties: {
                pointA: { x: 0, y: 0, z: 0 },
                pointB: { x: 1, y: 0, z: 0 },
                speed: 1,
                pingPong: true
            }
        }, { id: 'patrol-behavior', targetKind: 'object' })] }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    harness.runtime.update(0.75);
    assert.ok(Math.abs(object.position.x - 0.75) < 1e-9);
    harness.runtime.update(0.5);
    assert.ok(Math.abs(object.position.x - 0.75) < 1e-9);
    harness.runtime.update(0.25);
    assert.ok(Math.abs(object.position.x - 0.5) < 1e-9);
    harness.runtime.update(0.25);
    assert.ok(Math.abs(object.position.x - 0.25) < 1e-9);
    harness.runtime.destroy();
});
