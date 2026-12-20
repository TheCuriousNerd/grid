// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { ModuleManager } from '../src/core/ModuleManager.js';
import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
import { ComponentRuntimeManager } from '../src/modules/core/components/ComponentRuntimeManager.js';
import {
    createParentAttachmentComponentDefinition
} from '../src/modules/core/components/builtins/ParentAttachmentComponent.js';
import CoreScene from '../src/modules/core/scene/index.js';

function waitForAsyncWork(turns = 8) {
    let promise = Promise.resolve();
    for (let index = 0; index < turns; index++) {
        promise = promise.then(() => new Promise((resolve) => setImmediate(resolve)));
    }
    return promise;
}

function createHarness(registry, { activeLayer = null } = {}) {
    const entities = new Map();
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.entities') {
                    return { api: { get: (objectId) => entities.get(objectId) || null } };
                }
                if (id === 'core.scene') {
                    return { api: { getPlayerPose: () => ({ position: { x: 0, y: 0, z: 0 } }) } };
                }
                if (id === 'core.spaces' && activeLayer !== null) {
                    return { api: {
                        getActiveLayer: () => activeLayer,
                        getActiveEntityIds: () => new Set(entities.keys())
                    } };
                }
                return null;
            },
            emit() {}
        }
    };
    const manager = new ComponentRuntimeManager(
        grid,
        registry,
        { get: () => null },
        { api: {} }
    );
    return { entities, grid, manager };
}

function registerProbe(registry, type, createRuntime) {
    registry.register({
        type,
        version: 1,
        displayName: type,
        targets: ['object'],
        defaultProperties: { revision: 0 },
        propertySchema: { revision: { type: 'number' } },
        createRuntime
    });
}

function component(registry, type, id, properties = {}) {
    return registry.create(type, properties, { id, targetKind: 'object' });
}

test('managed post-update seams are active-only and contain render failures', () => {
    const manager = new ModuleManager({});
    let calls = 0;
    manager.modules.set('core.scene', {
        onPostUpdate() {
            calls++;
            throw new Error('render failed');
        }
    });
    manager.states.set('core.scene', 'active');
    const previousError = console.error;
    console.error = () => {};
    try {
        assert.equal(manager.postUpdate('core.scene', 1 / 60), false,
            'the managed seam catches a renderer failure');
        assert.equal(calls, 1);
        assert.equal(manager._postUpdateErrorCounts.get('core.scene'), 1);
        manager.states.set('core.scene', 'disabled');
        assert.equal(manager.postUpdate('core.scene', 1 / 60), false);
        assert.equal(calls, 1, 'a session-disabled scene cannot keep rendering');
    } finally {
        console.error = previousError;
    }
});

test('the scene renderer consumes scheduled scaled time and preserves raw fallback time', () => {
    const deltas = [];
    const seamDeltas = [];
    let scheduled = true;
    const scene = {
        renderer: {},
        scene: {},
        camera: {},
        postProcessManager: { render: (delta) => deltas.push(delta) },
        grid: {
            modules: {
                get(id) {
                    if (id !== 'core.components') return null;
                    return {
                        api: {
                            runScheduledRenderFrame(render) {
                                if (!scheduled) return false;
                                render({ phase: 'render', delta: 0, paused: true });
                                return true;
                            }
                        }
                    };
                },
                emit(event, payload) {
                    if (event === 'scene:before-render') seamDeltas.push(payload.deltaTime);
                }
            }
        }
    };

    CoreScene.api.renderFrame.call(scene, 0.25);
    scheduled = false;
    CoreScene.api.renderFrame.call(scene, 0.25);
    assert.deepEqual(deltas, [0, 0.25],
        'paused/scaled scheduler time drives a live seam while fallback rendering uses Engine time');
    assert.deepEqual(seamDeltas, [0, 0.25],
        'placed DOM synchronization uses the same final scheduled render timing');
});

test('runtime manager maps legacy priorities into phases and preserves the render seam', async () => {
    const registry = new ComponentRegistry();
    const calls = [];

    registerProbe(registry, 'legacy-update-probe', () => ({
        needsUpdate: true,
        updateFrame() { calls.push('legacy-update'); }
    }));
    registerProbe(registry, 'legacy-late-probe', () => ({
        needsUpdate: true,
        updatePriority: 50,
        updateFrame() { calls.push('legacy-late'); }
    }));
    registerProbe(registry, 'legacy-pre-probe', () => ({
        needsUpdate: true,
        updatePriority: 100,
        updateFrame() { calls.push('legacy-pre'); }
    }));
    registerProbe(registry, 'custom-phase-probe', () => ({
        scheduleTasks: [
            { id: 'fixed', phase: 'fixed', method: 'fixedFrame', continuous: true },
            {
                id: 'update',
                phase: 'update',
                method: 'updateFrame',
                continuous: true,
                after: 'instance:legacy-update-instance'
            },
            {
                id: 'adjacent',
                phase: 'render-adjacent',
                method: 'renderAdjacentFrame',
                continuous: true
            }
        ],
        fixedFrame() { calls.push('custom-fixed'); },
        updateFrame() { calls.push('custom-update'); },
        renderAdjacentFrame() { calls.push('custom-adjacent'); }
    }));

    const harness = createHarness(registry);
    const object = {
        id: 'scheduled-object',
        visible: true,
        position: { x: 0, y: 0, z: 0 },
        data: {
            components: [
                component(registry, 'custom-phase-probe', 'custom-phase-instance'),
                component(registry, 'legacy-pre-probe', 'legacy-pre-instance'),
                component(registry, 'legacy-late-probe', 'legacy-late-instance'),
                component(registry, 'legacy-update-probe', 'legacy-update-instance')
            ]
        }
    };
    harness.entities.set(object.id, object);
    harness.manager.attachObject(object);
    await waitForAsyncWork();

    harness.manager.update(1 / 60);
    assert.ok(harness.manager.runScheduledRenderFrame(() => calls.push('render')));
    assert.deepEqual(calls, [
        'custom-fixed',
        'legacy-update',
        'custom-update',
        'legacy-late',
        'legacy-pre',
        'render',
        'custom-adjacent'
    ]);

    const countAfterFrame = calls.length;
    assert.equal(harness.manager.runScheduledRenderFrame(() => calls.push('duplicate-render')), false);
    assert.equal(calls.length, countAfterFrame, 'a render seam closes each begun frame exactly once');

    const customProfile = harness.manager.getProfile('custom-phase-instance');
    assert.deepEqual(new Set(customProfile.phases),
        new Set(['fixed', 'update', 'render-adjacent']));
    assert.equal(customProfile.updateCount, 3);
    assert.equal(customProfile.status, 'ready');
    assert.equal(harness.manager.getProfile('legacy-pre-instance').tasks[0].phase, 'pre-render');
    assert.equal(harness.manager.getProfilerSnapshot().phases['render-adjacent'].lastUpdateCount, 1);

    harness.manager.destroy();
});

test('object runtimes in one active layer share the same space budget', async () => {
    const registry = new ComponentRegistry();
    const calls = [];
    registerProbe(registry, 'space-budget-probe', (context) => ({
        scheduleTasks: [{
            id: 'update',
            phase: 'update',
            continuous: true,
            cost: { gpu: 1 },
            method: 'updateFrame'
        }],
        updateFrame() { calls.push(context.target.id); }
    }));
    const harness = createHarness(registry, { activeLayer: 7 });
    harness.manager.scheduler.budgets.space.gpu = 1;
    for (const id of ['object-a', 'object-b']) {
        const object = {
            id,
            visible: true,
            data: {
                components: [component(
                    registry,
                    'space-budget-probe',
                    'component-' + id
                )]
            }
        };
        harness.entities.set(id, object);
        harness.manager.attachObject(object);
    }
    await waitForAsyncWork();

    harness.manager.runScheduledFrame(1 / 60);
    assert.equal(calls.length, 1, 'the second object is bounded by the shared layer budget');
    const snapshot = harness.manager.getProfilerSnapshot();
    assert.deepEqual(snapshot.spaces.map((space) => space.id), ['7']);
    assert.equal(snapshot.instances.filter((entry) => entry.status === 'throttled').length, 1);
    harness.manager.destroy();
});

test('wide and deep attachment subtrees remain atomic when component CPU is exhausted', async () => {
    const registry = new ComponentRegistry();
    registry.register(createParentAttachmentComponentDefinition());
    const harness = createHarness(registry, { activeLayer: 7 });
    const makeObject = (id, parentObjectId = null, localX = 0) => ({
        id,
        visible: true,
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Object3D(),
        data: {
            components: parentObjectId ? [component(
                registry,
                'parent-attachment',
                `attachment-${id}`,
                { parentObjectId, localX }
            )] : []
        }
    });

    const root = makeObject('hierarchy-root');
    const wide = Array.from({ length: 48 }, (_, index) =>
        makeObject(`wide-${String(index).padStart(2, '0')}`, root.id, index + 1));
    const chain = [makeObject('chain-00', root.id, 100)];
    for (let index = 1; index < 48; index++) {
        chain.push(makeObject(
            `chain-${String(index).padStart(2, '0')}`,
            chain[index - 1].id,
            1
        ));
    }
    const all = [root, ...wide, ...chain];
    for (const object of all) {
        harness.entities.set(object.id, object);
        harness.manager.attachObject(object);
    }
    await waitForAsyncWork();

    // No ordinary budgeted task could run under these limits. Attachment
    // transforms are structural, so every descendant must still update.
    for (const scope of ['instance', 'type', 'space', 'global']) {
        harness.manager.scheduler.budgets[scope].cpuMs = 0;
    }
    root.position.x = 10;
    for (let frame = 0; frame < 3; frame++) {
        harness.manager.runScheduledFrame(1 / 60);
    }

    for (let index = 0; index < wide.length; index++) {
        assert.ok(Math.abs(wide[index].mesh.position.x - (11 + index)) < 1e-9,
            `wide child ${index} follows the moved root`);
    }
    for (let index = 0; index < chain.length; index++) {
        assert.ok(Math.abs(chain[index].mesh.position.x - (110 + index)) < 1e-9,
            `deep child ${index} follows the moved root`);
    }

    // A selected intermediate parent is materialized in world space during a
    // gesture. Everything below that sub-parent must follow it just as though
    // the root of the whole graph were being moved.
    const subParentIndex = 20;
    const subParent = chain[subParentIndex];
    subParent._suspendParentAttachment = true;
    subParent.position.set(500, 0, 0);
    subParent.mesh.position.copy(subParent.position);
    harness.manager.runScheduledFrame(1 / 60);
    for (let index = subParentIndex + 1; index < chain.length; index++) {
        assert.ok(Math.abs(
            chain[index].mesh.position.x - (500 + index - subParentIndex)
        ) < 1e-9, `deep child ${index} follows the moved sub-parent`);
    }

    const profiles = harness.manager.getProfilerSnapshot().instances
        .filter((entry) => entry.type === 'parent-attachment');
    assert.equal(profiles.length, wide.length + chain.length);
    assert.equal(profiles.every((entry) => !entry.disabled), true,
        'shared budget pressure never permanently disables part of the hierarchy');
    harness.manager.destroy();
});

test('component-slot updates precede the post-update render seam and explicit tasks default dirty', async () => {
    const registry = new ComponentRegistry();
    const calls = [];
    registerProbe(registry, 'split-phase-probe', () => ({
        needsUpdate: true,
        scheduleTasks: [
            { id: 'update', phase: 'update', method: 'updateFrame' },
            { id: 'pre', phase: 'pre-render', method: 'preFrame', continuous: true },
            { id: 'adjacent', phase: 'render-adjacent', method: 'adjacentFrame', continuous: true },
            { id: 'events', phase: 'events', method: 'handleEvent' }
        ],
        updateFrame() { calls.push('component-update'); },
        preFrame() { calls.push('pre-render'); },
        adjacentFrame() { calls.push('render-adjacent'); },
        handleEvent(name) { calls.push(`event:${name}`); }
    }));
    const harness = createHarness(registry);
    const object = {
        id: 'split-object', visible: true,
        data: { components: [component(registry, 'split-phase-probe', 'split-instance')] }
    };
    harness.entities.set(object.id, object);
    harness.manager.attachObject(object);
    await waitForAsyncWork();
    const record = harness.manager.getRecord('split-instance');
    record.scheduleHandle.queueEvent({ type: 'queued' });

    calls.push('entity-update');
    harness.manager.update(1 / 60);
    calls.push('later-module-update');
    harness.manager.runScheduledRenderFrame(() => calls.push('render'));
    assert.deepEqual(calls, [
        'entity-update', 'component-update', 'later-module-update',
        'pre-render', 'render', 'render-adjacent', 'event:queued'
    ]);

    calls.length = 0;
    harness.manager.update(1 / 60);
    harness.manager.runScheduledRenderFrame(() => calls.push('render'));
    assert.deepEqual(calls, ['pre-render', 'render', 'render-adjacent'],
        'an explicit task is one-shot dirty even when the runtime also advertises needsUpdate');
    harness.manager.destroy();
});

test('runtime scheduling context controls dirty, sleep, and wake state', async () => {
    const registry = new ComponentRegistry();
    const calls = [];
    let runtimeContext = null;
    registerProbe(registry, 'dirty-sleep-probe', (context) => {
        runtimeContext = context;
        return {
            scheduleTasks: [{
                id: 'dirty-update',
                phase: 'update',
                method: 'updateFrame',
                continuous: false,
                dirty: false
            }],
            updateFrame() { calls.push('run'); }
        };
    });

    const harness = createHarness(registry);
    const object = {
        id: 'dirty-object',
        visible: true,
        data: {
            components: [component(registry, 'dirty-sleep-probe', 'dirty-sleep-instance')]
        }
    };
    harness.entities.set(object.id, object);
    harness.manager.attachObject(object);
    await waitForAsyncWork();

    harness.manager.runScheduledFrame(1 / 60);
    assert.deepEqual(calls, [], 'a clean non-continuous task stays idle');
    assert.equal(runtimeContext.markDirty('property-changed'), 1);
    harness.manager.runScheduledFrame(1 / 60);
    assert.deepEqual(calls, ['run']);
    harness.manager.runScheduledFrame(1 / 60);
    assert.deepEqual(calls, ['run'], 'dirty work is consumed exactly once');

    assert.equal(runtimeContext.sleep('creator-paused'), 1);
    assert.equal(runtimeContext.markDirty('while-paused'), 1);
    harness.manager.runScheduledFrame(1 / 60);
    assert.deepEqual(calls, ['run'], 'explicit sleep suppresses dirty work');
    assert.equal(harness.manager.getProfile('dirty-sleep-instance').sleeping, true);

    assert.equal(runtimeContext.wake('creator-resumed'), 1);
    harness.manager.runScheduledFrame(1 / 60);
    assert.deepEqual(calls, ['run', 'run']);
    const profile = harness.manager.getProfile('dirty-sleep-instance');
    assert.equal(profile.sleeping, false);
    assert.ok(profile.wakeReasons.includes('creator-resumed'));

    harness.manager.destroy();
});

test('runtime replacement and teardown remove superseded scheduler tasks', async () => {
    const registry = new ComponentRegistry();
    const frames = [];
    const destroyed = [];
    let generation = 0;
    registerProbe(registry, 'replacement-probe', () => {
        const ownGeneration = ++generation;
        return {
            needsUpdate: true,
            updateFrame() { frames.push(ownGeneration); },
            destroy() { destroyed.push(ownGeneration); }
        };
    });

    const harness = createHarness(registry);
    const object = {
        id: 'replacement-object',
        visible: true,
        data: {
            components: [component(
                registry,
                'replacement-probe',
                'replacement-instance',
                { revision: 1 }
            )]
        }
    };
    harness.entities.set(object.id, object);
    harness.manager.attachObject(object);
    await waitForAsyncWork();
    harness.manager.runScheduledFrame(1 / 60);
    assert.deepEqual(frames, [1]);

    object.data.components[0].properties.revision = 2;
    harness.manager.reconcileObject(object);
    await waitForAsyncWork();
    assert.deepEqual(destroyed, [1]);
    harness.manager.runScheduledFrame(1 / 60);
    assert.deepEqual(frames, [1, 2],
        'the replacement frame must not also invoke its superseded task');
    assert.equal(harness.manager.getProfile('replacement-instance').tasks.length, 1);

    harness.manager.detachObject(object.id);
    assert.deepEqual(destroyed, [1, 2]);
    harness.manager.runScheduledFrame(1 / 60);
    assert.deepEqual(frames, [1, 2], 'detached runtimes consume no scheduler budget');
    assert.equal(harness.manager.getProfile('replacement-instance'), null);

    harness.manager.destroy();
    assert.equal(harness.manager.runScheduledFrame(1 / 60), false);
    assert.equal(harness.manager.runScheduledRenderFrame(() => {}), false,
        'a missing runtime frame lets the scene use its fallback renderer');
    assert.deepEqual(destroyed, [1, 2], 'teardown does not destroy detached runtimes twice');
});

test('transient scheduled failures recover manager status and standalone tasks require owners', async () => {
    const registry = new ComponentRegistry();
    let fail = true;
    let publishDomainError = false;
    registerProbe(registry, 'recovery-probe', (context) => ({
        scheduleTasks: [{ id: 'update', phase: 'update', method: 'updateFrame', continuous: true }],
        updateFrame() {
            if (fail) throw new Error('temporary schedule failure');
            if (publishDomainError) context.setStatus('error', 'domain-owned status');
        }
    }));
    const harness = createHarness(registry);
    const object = {
        id: 'recovery-object', visible: true,
        data: { components: [component(registry, 'recovery-probe', 'recovery-instance')] }
    };
    harness.entities.set(object.id, object);
    harness.manager.attachObject(object);
    await waitForAsyncWork();

    harness.manager.runScheduledFrame(1 / 60);
    assert.equal(harness.manager.getStatus({ kind: 'object', id: object.id }, 'recovery-instance').state,
        'error');
    fail = false;
    harness.manager.runScheduledFrame(1 / 60);
    assert.deepEqual(
        harness.manager.getStatus({ kind: 'object', id: object.id }, 'recovery-instance'),
        { state: 'ready', message: '' }
    );
    fail = true;
    harness.manager.runScheduledFrame(1 / 60);
    fail = false;
    publishDomainError = true;
    harness.manager.runScheduledFrame(1 / 60);
    assert.deepEqual(
        harness.manager.getStatus({ kind: 'object', id: object.id }, 'recovery-instance'),
        { state: 'error', message: 'domain-owned status' },
        'scheduler recovery cannot erase an explicit runtime-owned status'
    );

    assert.throws(() => harness.manager.registerScheduledTask({
        id: 'unowned', phase: 'update', run() {}
    }), /requires its module owner/);
    const dispose = harness.manager.registerScheduledTask({
        id: 'owned-task', instanceId: 'owned-task', type: 'plugin', phase: 'update',
        owner: 'ext.probe', run() {}
    });
    assert.equal(harness.manager.exportScheduledTasks().length, 1);
    assert.equal(harness.manager.unregisterScheduledOwner('ext.probe'), true);
    assert.equal(dispose(), false, 'owner cleanup makes the context disposer safely stale');
    harness.manager.destroy();
});

test('standalone task disposers resolve the carried registration after components reload', () => {
    const registry = new ComponentRegistry();
    const harness = createHarness(registry);
    const originalGet = harness.grid.modules.get.bind(harness.grid.modules);
    let liveManager = harness.manager;
    harness.grid.modules.get = (id) => id === 'core.components'
        ? { runtime: liveManager }
        : originalGet(id);
    const dispose = harness.manager.registerScheduledTask({
        id: 'carried-task', instanceId: 'carried-task', type: 'plugin', phase: 'update',
        owner: 'ext.carried', run() {}
    });
    const scheduledTasks = harness.manager.exportScheduledTasks();
    harness.manager.destroy();
    liveManager = new ComponentRuntimeManager(
        harness.grid,
        registry,
        { get: () => null },
        { api: {} },
        { scheduledTasks }
    );
    assert.ok(liveManager.scheduler.getTaskStatus('carried-task'));
    assert.equal(dispose(), true);
    assert.equal(liveManager.scheduler.getTaskStatus('carried-task'), null);
    assert.equal(dispose(), false);
    liveManager.destroy();
});
