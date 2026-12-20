// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    COMPONENT_PHASES,
    ComponentScheduleCycleError,
    ComponentScheduleDependencyError,
    ComponentScheduler,
    REQUIRED_COMPONENT_CPU
} from '../src/modules/core/components/ComponentScheduler.js';

const generousBudgets = {
    instance: { cpuMs: 100, gpu: 100, events: 100, queue: 100 },
    type: { cpuMs: 100, gpu: 100, events: 100, queue: 100 },
    space: { cpuMs: 100, gpu: 100, events: 100, queue: 100 },
    global: { cpuMs: 100, gpu: 100, events: 100, queue: 100 }
};

function task(id, phase, calls, options = {}) {
    return {
        id,
        instanceId: options.instanceId || id,
        type: options.type || 'probe',
        spaceId: options.spaceId || 'space-a',
        phase,
        run(context) {
            calls.push(context.event ? `${id}:${context.event.type}` : id);
        },
        ...options
    };
}

test('declared phases execute in stable topological order around the render seam', () => {
    const calls = [];
    const scheduler = new ComponentScheduler({
        fixedStep: 0.1,
        maxFrameDelta: 1,
        budgets: generousBudgets
    });

    // Deliberately register peers in reverse lexical order. Stable keys, not
    // Set/registration order, choose the equal-dependency result.
    scheduler.registerTask(task('update-z', 'update', calls));
    scheduler.registerTask(task('events-a', 'events', calls, { dirty: false }));
    scheduler.registerTask(task('adjacent-a', 'render-adjacent', calls));
    scheduler.registerTask(task('pre-a', 'pre-render', calls));
    scheduler.registerTask(task('late-a', 'late-transform', calls));
    scheduler.registerTask(task('fixed-a', 'fixed', calls, { continuous: true }));
    scheduler.registerTask(task('update-a', 'update', calls));
    scheduler.registerTask(task('update-middle', 'update', calls, {
        after: ['update-a'],
        before: ['update-z']
    }));
    assert.equal(scheduler.queueEvent('events-a', { type: 'ping' }), true);

    scheduler.runFrame(0.1, { onRender: () => calls.push('render') });

    assert.deepEqual(COMPONENT_PHASES, [
        'fixed', 'update', 'late-transform', 'rig-pose', 'pre-render', 'render-adjacent', 'events'
    ]);
    assert.deepEqual(calls, [
        'fixed-a',
        'update-a', 'update-middle', 'update-z',
        'late-a', 'pre-a', 'render', 'adjacent-a', 'events-a:ping'
    ]);
    scheduler.destroy();
});

test('executable ordering uses deterministic UTF-16 code-unit comparison', () => {
    const calls = [];
    const scheduler = new ComponentScheduler({ budgets: generousBudgets });
    const localeCompareDescriptor = Object.getOwnPropertyDescriptor(
        String.prototype,
        'localeCompare'
    );
    Object.defineProperty(String.prototype, 'localeCompare', {
        ...localeCompareDescriptor,
        value() {
            throw new Error('locale collation must not determine executable order');
        }
    });
    try {
        scheduler.registerTask(task('stable-z', 'update', calls, { stableKey: 'z' }));
        scheduler.registerTask(task('stable-umlaut', 'update', calls, { stableKey: 'ä' }));
        scheduler.registerTask(task('z-id', 'update', calls, { stableKey: 'same' }));
        scheduler.registerTask(task('ä-id', 'update', calls, { stableKey: 'same' }));
        scheduler.runFrame(0);
        assert.ok(scheduler.getProfilerSnapshot());
    } finally {
        Object.defineProperty(String.prototype, 'localeCompare', localeCompareDescriptor);
    }

    assert.deepEqual(calls, ['z-id', 'ä-id', 'stable-z', 'stable-umlaut']);
    scheduler.destroy();
});

test('independent registrations defer compilation without disturbing executable order', () => {
    const calls = [];
    const scheduler = new ComponentScheduler({ budgets: generousBudgets });
    scheduler.registerTask(task('fixed-a', 'fixed', calls, { continuous: true }));
    scheduler.registerTask(task('update-b', 'update', calls, { continuous: true }));
    scheduler.runFrame(1 / 60);
    assert.deepEqual(calls, ['fixed-a', 'update-b']);
    assert.equal(scheduler.compiled.has('update'), true);
    assert.equal(scheduler.compiled.has('fixed'), true);

    // A space load registers thousands of runtimes that declare no dependency
    // and that nothing depends on. Those cannot introduce a cycle, so they may
    // not recompile the graph: only their own phase is invalidated, and the
    // order is rebuilt once at the next frame.
    scheduler.registerTask(task('update-a', 'update', calls, { continuous: true }));
    assert.equal(scheduler.compiled.has('update'), false,
        'the registered task\'s phase is invalidated');
    assert.equal(scheduler.compiled.has('fixed'), true,
        'an unrelated phase keeps its compiled order');

    calls.length = 0;
    scheduler.runFrame(1 / 60);
    assert.deepEqual(calls, ['fixed-a', 'update-a', 'update-b'],
        'a deferred compile still orders by stable key, not registration order');

    // A task that something already refers to does change edges, so its
    // registration compiles eagerly and can still be rejected.
    scheduler.registerTask(task('update-c', 'update', calls, {
        continuous: true, after: ['update-late']
    }));
    assert.equal(scheduler.compiled.has('update'), true, 'a declared dependency compiles eagerly');
    assert.throws(() => scheduler.registerTask(task('update-late', 'update', calls, {
        after: ['update-c']
    })), ComponentScheduleCycleError);
    assert.equal(scheduler.getTaskStatus('update-late'), null);
    scheduler.destroy();
});

test('cycles and contradictory cross-phase edges fail atomically with actionable paths', () => {
    const scheduler = new ComponentScheduler({ budgets: generousBudgets });
    scheduler.registerTask({
        id: 'alpha', instanceId: 'alpha', type: 'probe', phase: 'update',
        after: ['beta'], run() {}
    });
    const compiledUpdate = scheduler.compiled.get('update');
    assert.ok(compiledUpdate, 'a declared dependency compiles its phase eagerly');
    assert.throws(() => scheduler.registerTask({
        id: 'beta', instanceId: 'beta', type: 'probe', phase: 'update',
        after: ['alpha'], run() {}
    }), (error) => {
        assert.ok(error instanceof ComponentScheduleCycleError);
        assert.equal(error.phase, 'update');
        assert.match(error.message, /alpha.*beta.*alpha|beta.*alpha.*beta/);
        return true;
    });
    assert.equal(scheduler.getTaskStatus('beta'), null, 'rejected graph mutation leaves no task');
    assert.equal(scheduler.compiled.get('update'), compiledUpdate,
        'a rolled-back registration restores the compiled order it invalidated');
    assert.equal(scheduler.instanceMetrics.has('beta'), false,
        'a rolled-back registration leaves no instance metrics behind');

    scheduler.registerTask({
        id: 'pre', instanceId: 'pre', type: 'probe', phase: 'pre-render', run() {}
    });
    assert.throws(() => scheduler.registerTask({
        id: 'too-early', instanceId: 'too-early', type: 'probe', phase: 'update',
        after: ['pre'], run() {}
    }), ComponentScheduleDependencyError);
    scheduler.destroy();
});

test('runtime task batches roll back atomically and invalid entrypoints fail before registration', () => {
    const scheduler = new ComponentScheduler({ budgets: generousBudgets });
    assert.throws(() => scheduler.registerRuntime({ runtime: {} }, {
        instanceId: 'batch',
        type: 'probe',
        tasks: [
            { id: 'a', taskId: 'batch:a', phase: 'update', after: ['batch:b'], run() {} },
            { id: 'b', taskId: 'batch:b', phase: 'update', after: ['batch:a'], run() {} }
        ]
    }), ComponentScheduleCycleError);
    assert.equal(scheduler.getTaskStatus('batch'), null,
        'a rejected later task cannot leak an earlier batch member');

    assert.throws(() => scheduler.registerRuntime({ runtime: {} }, {
        instanceId: 'missing-method',
        tasks: [{ id: 'invalid', phase: 'update', method: 'doesNotExist' }]
    }), /requires runtime method 'doesNotExist'/);
    assert.equal(scheduler.getTaskStatus('missing-method'), null);
    scheduler.destroy();
});

test('the shared fixed clock bounds catch-up and preserves pause, time scale, and interpolation', () => {
    const ticks = [];
    const scheduler = new ComponentScheduler({
        fixedStep: 0.1,
        maxCatchUpSteps: 3,
        maxFrameDelta: 1,
        timeScale: 0.5,
        budgets: generousBudgets
    });
    scheduler.registerTask({
        id: 'physics', instanceId: 'world', type: 'physics', phase: 'fixed',
        continuous: true,
        run(context) {
            ticks.push({ tick: context.fixedTick, delta: context.delta });
        }
    });

    let frame = scheduler.runFrame(0.5);
    assert.equal(frame.fixedSteps, 2);
    assert.equal(ticks.length, 2);
    assert.ok(Math.abs(frame.interpolationAlpha - 0.5) < 1e-9);
    assert.equal(frame.droppedTime, 0);

    scheduler.setPaused(true, 'editor');
    frame = scheduler.runFrame(0.5);
    assert.equal(frame.fixedSteps, 0);
    assert.equal(ticks.length, 2);
    assert.ok(Math.abs(frame.interpolationAlpha - 0.5) < 1e-9,
        'pause retains the partial fixed tick');

    scheduler.setPaused(false);
    assert.equal(scheduler.setTimeScale(2), true);
    frame = scheduler.runFrame(0.2);
    assert.equal(frame.fixedSteps, 3);
    assert.ok(Math.abs(frame.droppedTime - 0.15) < 1e-9,
        'excess catch-up time is deliberately dropped and reported');
    assert.equal(ticks.length, 5);
    assert.equal(scheduler.getProfilerSnapshot().clock.fixedTick, 5);
    scheduler.destroy();
});

test('pause freezes simulation and events while render-side presentation remains live', () => {
    const calls = [];
    const scheduler = new ComponentScheduler({ budgets: generousBudgets });
    scheduler.registerTask(task('update', 'update', calls, { continuous: true }));
    scheduler.registerTask(task('pre', 'pre-render', calls, { continuous: true }));
    scheduler.registerTask(task('adjacent', 'render-adjacent', calls, { continuous: true }));
    scheduler.registerTask(task('event', 'events', calls, { dirty: false }));
    scheduler.queueEvent('event', { type: 'queued' });
    scheduler.setPaused(true, 'creator');

    scheduler.runFrame(1 / 60, { onRender: () => calls.push('render') });
    assert.deepEqual(calls, ['pre', 'render', 'adjacent']);
    assert.equal(scheduler.getTaskStatus('event')[0].queuedEvents, 1);

    scheduler.setPaused(false);
    scheduler.runFrame(1 / 60, { onRender: () => calls.push('render-2') });
    assert.deepEqual(calls.slice(3), ['update', 'pre', 'render-2', 'adjacent', 'event:queued']);
    scheduler.destroy();
});

test('tasks are dirty-driven by default and visibility, distance, and rate sleep consume no budget', () => {
    let visible = true;
    let distance = 0;
    let dirtyRuns = 0;
    let policyRuns = 0;
    const scheduler = new ComponentScheduler({
        fixedStep: 0.1,
        maxFrameDelta: 1,
        visibilityResolver: () => visible,
        distanceResolver: () => distance,
        budgets: generousBudgets
    });
    scheduler.registerTask({
        id: 'dirty', instanceId: 'dirty-instance', type: 'probe', phase: 'update',
        run() { dirtyRuns++; }
    });
    scheduler.registerTask({
        id: 'policy', instanceId: 'policy-instance', type: 'probe', phase: 'update',
        continuous: true,
        sleepWhenHidden: true,
        maxDistance: 10,
        updateRateHz: 2,
        run() { policyRuns++; }
    });

    scheduler.runFrame(0.25);
    scheduler.runFrame(0.24);
    assert.equal(dirtyRuns, 1, 'an ordinary task clears dirty after one update');
    assert.equal(policyRuns, 1, 'the update-rate policy skips an early poll');

    visible = false;
    scheduler.runFrame(0.5);
    assert.equal(policyRuns, 1);
    let snapshot = scheduler.getProfilerSnapshot();
    const sleeping = snapshot.instances.find((entry) => entry.id === 'policy-instance');
    assert.equal(sleeping.status, 'sleeping');
    assert.deepEqual(sleeping.sleepReasons, ['hidden']);
    assert.equal(snapshot.budgets.usage.global.cpuMs, 0,
        'a sleeping frame charges no continuing CPU budget');

    visible = true;
    distance = 20;
    scheduler.runFrame(0.5);
    assert.equal(policyRuns, 1, 'distance sleep remains active when visible');
    distance = 0;
    scheduler.wake('policy-instance', 'target-moved-near');
    scheduler.markDirty('dirty-instance', 'configuration-changed');
    scheduler.runFrame(0.5);
    assert.equal(policyRuns, 2);
    assert.equal(dirtyRuns, 2);
    snapshot = scheduler.getProfilerSnapshot();
    assert.ok(snapshot.instances.find((entry) => entry.id === 'policy-instance')
        .wakeReasons.includes('target-moved-near'));
    scheduler.destroy();
});

test('a dirty-driven task can request its next frame while it is running', () => {
    const scheduler = new ComponentScheduler({ budgets: generousBudgets });
    let runs = 0;
    scheduler.registerTask({
        id: 'self-dirty', instanceId: 'self-dirty', type: 'probe', phase: 'update',
        run(context) {
            runs++;
            if (runs === 1) context.markDirty('continue-next-frame');
        }
    });

    scheduler.runFrame(0);
    assert.equal(scheduler.getTaskStatus('self-dirty')[0].dirty, true);
    scheduler.runFrame(0);
    scheduler.runFrame(0);
    assert.equal(runs, 2);
    assert.equal(scheduler.getTaskStatus('self-dirty')[0].dirty, false);
    scheduler.destroy();
});

test('throwing sleep policies are isolated and disabled at the task boundary', () => {
    const calls = [];
    const scheduler = new ComponentScheduler({
        budgets: { ...generousBudgets, disableAfter: 2 }
    });
    scheduler.registerTask(task('healthy-policy-peer', 'update', calls, {
        continuous: true,
        stableKey: 'z'
    }));
    scheduler.registerTask({
        id: 'bad-policy', instanceId: 'bad-policy', type: 'probe', phase: 'update',
        continuous: true,
        stableKey: 'a',
        sleepWhenHidden: true,
        isVisible() { throw new Error('visibility policy failed'); },
        run() { calls.push('bad-policy'); }
    });

    assert.doesNotThrow(() => scheduler.runFrame(0));
    assert.equal(scheduler.getTaskStatus('bad-policy')[0].status, 'error');
    assert.deepEqual(calls, ['healthy-policy-peer']);
    assert.doesNotThrow(() => scheduler.runFrame(0));
    assert.equal(scheduler.getTaskStatus('bad-policy')[0].disabled, true);
    assert.deepEqual(calls, ['healthy-policy-peer', 'healthy-policy-peer']);
    assert.equal(scheduler.getProfilerSnapshot().instances
        .find((entry) => entry.id === 'bad-policy').errorCount, 2);
    scheduler.destroy();
});

test('a throwing thenable getter is contained as a task fault', () => {
    const scheduler = new ComponentScheduler({
        budgets: { ...generousBudgets, disableAfter: 2 }
    });
    scheduler.registerTask({
        id: 'bad-thenable', instanceId: 'bad-thenable', type: 'probe', phase: 'update',
        continuous: true,
        run() {
            return Object.defineProperty({}, 'then', {
                get() { throw new Error('then getter failed'); }
            });
        }
    });

    assert.doesNotThrow(() => scheduler.runFrame(0));
    assert.equal(scheduler.getTaskStatus('bad-thenable')[0].status, 'error');
    assert.doesNotThrow(() => scheduler.runFrame(0));
    assert.equal(scheduler.getTaskStatus('bad-thenable')[0].disabled, true);
    assert.equal(scheduler.getProfilerSnapshot().instances[0].errorCount, 2);
    scheduler.destroy();
});

test('bounded event queues throttle across frames and deliberate events wake a sleeping runtime', () => {
    const handled = [];
    const scheduler = new ComponentScheduler({
        maxFrameDelta: 1,
        budgets: {
            instance: { cpuMs: 100, gpu: 100, events: 1, queue: 2 },
            type: { cpuMs: 100, gpu: 100, events: 10, queue: 10 },
            space: { cpuMs: 100, gpu: 100, events: 10, queue: 10 },
            global: { cpuMs: 100, gpu: 100, events: 10, queue: 10 },
            disableAfter: 10,
            throttleFrames: 1
        }
    });
    scheduler.registerTask({
        id: 'event-task', instanceId: 'listener', type: 'logic', phase: 'events',
        dirty: false,
        sleeping: true,
        run(context) { handled.push(context.event.value); }
    });

    assert.equal(scheduler.queueEvent('listener', { type: 'message', value: 1 }), true);
    assert.equal(scheduler.queueEvent('listener', { type: 'message', value: 2 }), true);
    assert.equal(scheduler.queueEvent('listener', { type: 'message', value: 3 }), false);
    scheduler.runFrame(0);
    assert.deepEqual(handled, [1]);
    scheduler.runFrame(0);
    assert.deepEqual(handled, [1, 2]);

    const instance = scheduler.getProfilerSnapshot().instances[0];
    assert.equal(instance.events.processed, 2);
    assert.equal(instance.events.dropped, 1);
    assert.equal(instance.events.queued, 0);
    assert.ok(instance.wakeReasons.includes('event:message'));
    scheduler.destroy();
});

test('wakeOnEvent false preserves sleep and undeliverable events remain queued', () => {
    const handled = [];
    const scheduler = new ComponentScheduler({
        budgets: {
            ...generousBudgets,
            instance: { ...generousBudgets.instance, cpuMs: 1 },
            disableAfter: 5
        }
    });
    scheduler.registerTask({
        id: 'sleeping-event', instanceId: 'sleeping', type: 'probe', phase: 'events',
        sleeping: true, wakeOnEvent: false,
        run(context) { handled.push(context.event.type); }
    });
    assert.equal(scheduler.queueEvent('sleeping', { type: 'held' }), true);
    scheduler.runFrame(0);
    assert.deepEqual(handled, []);
    assert.equal(scheduler.getTaskStatus('sleeping')[0].queuedEvents, 1);
    assert.equal(scheduler.getTaskStatus('sleeping')[0].sleeping, true);
    scheduler.wake('sleeping', 'manual');
    scheduler.runFrame(0);
    assert.deepEqual(handled, ['held']);

    scheduler.registerTask({
        id: 'throttled-event', instanceId: 'throttled', type: 'probe', phase: 'events',
        cost: { cpuMs: 2 }, run(context) { handled.push(context.event.type); }
    });
    scheduler.queueEvent('throttled', { type: 'budget-held' });
    scheduler.runFrame(0);
    assert.equal(scheduler.getTaskStatus('throttled')[0].queuedEvents, 1,
        'preflight throttling must not shift the event out of its queue');
    scheduler.destroy();
});

test('hierarchical GPU budgets select stable winners and gracefully throttle excess work', () => {
    const calls = [];
    const scheduler = new ComponentScheduler({
        budgets: {
            instance: { cpuMs: 100, gpu: 10, events: 10, queue: 10 },
            type: { cpuMs: 100, gpu: 1, events: 10, queue: 10 },
            space: { cpuMs: 100, gpu: 2, events: 10, queue: 10 },
            global: { cpuMs: 100, gpu: 2, events: 10, queue: 10 },
            disableAfter: 5,
            throttleFrames: 1
        }
    });
    scheduler.registerTask(task('same-type-z', 'update', calls, {
        type: 'particles', cost: { gpu: 1 }
    }));
    scheduler.registerTask(task('same-type-a', 'update', calls, {
        type: 'particles', cost: { gpu: 1 }
    }));
    scheduler.registerTask(task('other-type', 'update', calls, {
        type: 'media', cost: { gpu: 1 }
    }));

    scheduler.runFrame(0);
    assert.deepEqual(calls, ['other-type', 'same-type-a'],
        'stable order wins the bounded type budget; aggregate space/global caps still hold');
    const snapshot = scheduler.getProfilerSnapshot();
    assert.equal(snapshot.budgets.usage.global.gpu, 2);
    assert.equal(snapshot.instances.find((entry) => entry.id === 'same-type-z').status, 'throttled');
    scheduler.destroy();
});

test('required structural CPU work runs after the shared CPU budget is exhausted', () => {
    const calls = [];
    let now = 0;
    const scheduler = new ComponentScheduler({
        now: () => now,
        budgets: {
            instance: { cpuMs: 1, gpu: 100, events: 100, queue: 100 },
            type: { cpuMs: 1, gpu: 100, events: 100, queue: 100 },
            space: { cpuMs: 1, gpu: 100, events: 100, queue: 100 },
            global: { cpuMs: 1, gpu: 100, events: 100, queue: 100 },
            disableAfter: 2
        }
    });
    scheduler.registerTask({
        ...task('ordinary', 'update', calls),
        run() {
            calls.push('ordinary');
            now += 2;
        }
    });
    scheduler.registerTask({
        ...task('attachment', 'late-transform', calls),
        continuous: true,
        [REQUIRED_COMPONENT_CPU]: true
    });

    for (let frame = 0; frame < 3; frame++) scheduler.runFrame(1 / 60);

    assert.deepEqual(calls, [
        'ordinary', 'attachment',
        'attachment',
        'attachment'
    ], 'structural transforms keep running even when ordinary work consumes the frame budget');
    const status = scheduler.getTaskStatus('attachment')[0];
    assert.equal(status.disabled, false);
    assert.equal(status.status, 'ready');
    scheduler.destroy();
});

test('required attachment CPU stays profiled without starving budgeted sky updates', () => {
    let now = 0;
    const calls = [];
    const scheduler = new ComponentScheduler({
        now: () => now,
        budgets: {
            instance: { cpuMs: 1, gpu: 100, events: 100, queue: 100 },
            type: { cpuMs: 1, gpu: 100, events: 100, queue: 100 },
            space: { cpuMs: 1, gpu: 100, events: 100, queue: 100 },
            global: { cpuMs: 1, gpu: 100, events: 100, queue: 100 },
            throttleFrames: 1
        }
    });
    scheduler.registerTask(task('attachment', 'late-transform', calls, {
        type: 'parent-attachment', continuous: true,
        [REQUIRED_COMPONENT_CPU]: true,
        run() { calls.push('attachment'); now += 18; }
    }));
    scheduler.registerTask(task('sky', 'render-adjacent', calls, {
        type: 'space-lighting', continuous: true, cost: { cpuMs: 0.1 },
        run() { calls.push('sky'); now += 0.75; }
    }));
    scheduler.registerTask(task('later', 'render-adjacent', calls, {
        type: 'optional', continuous: true, after: ['sky'], cost: { cpuMs: 0.5 }
    }));

    for (let frame = 0; frame < 3; frame++) scheduler.runFrame(1 / 60);

    assert.deepEqual(calls, ['attachment', 'sky', 'attachment', 'sky', 'attachment', 'sky']);
    const snapshot = scheduler.getProfilerSnapshot();
    const attachment = snapshot.instances.find((entry) => entry.id === 'attachment');
    const sky = snapshot.instances.find((entry) => entry.id === 'sky');
    assert.equal(attachment.timing.lastMs, 18, 'required work remains visible in timing');
    assert.equal(attachment.budgets.usage.instance.cpuMs, 18);
    assert.equal(sky.budgets.usage.space.cpuMs, 0.75);
    assert.equal(sky.budgets.usage.global.cpuMs, 0.75);
    assert.equal(sky.updateCount, 3, 'sky keeps advancing under structural CPU load');
    assert.equal(sky.deferrals, 0);
    assert.equal(scheduler.getTaskStatus('later')[0].status, 'throttled',
        'ordinary tasks still compete for the bounded CPU pool');
    scheduler.destroy();
});

test('a CPU runaway is attributed, throttled, and disabled without charging later frames forever', () => {
    let now = 0;
    let runs = 0;
    const scheduler = new ComponentScheduler({
        now: () => now,
        budgets: {
            instance: { cpuMs: 1, gpu: 100, events: 10, queue: 10 },
            type: { cpuMs: 100, gpu: 100, events: 10, queue: 10 },
            space: { cpuMs: 100, gpu: 100, events: 10, queue: 10 },
            global: { cpuMs: 100, gpu: 100, events: 10, queue: 10 },
            disableAfter: 2,
            throttleFrames: 1
        }
    });
    scheduler.registerTask({
        id: 'runaway', instanceId: 'bad-component', type: 'expensive', phase: 'update',
        continuous: true,
        run() {
            runs++;
            now += 2;
        }
    });

    scheduler.runFrame(1 / 60);
    assert.equal(scheduler.getProfilerSnapshot().instances[0].status, 'throttled');
    scheduler.runFrame(1 / 60);
    scheduler.runFrame(1 / 60);
    assert.equal(runs, 1, 'the measured cost prevents another over-budget invocation');
    const instance = scheduler.getProfilerSnapshot().instances[0];
    assert.equal(instance.status, 'disabled');
    assert.equal(instance.budgetStrikes, 2);
    assert.equal(instance.timing.maxMs, 2);
    assert.equal(scheduler.getProfilerSnapshot().budgets.usage.global.cpuMs, 0,
        'disabled work consumes no continuing frame budget');

    assert.equal(scheduler.setEnabled('bad-component', true, 'creator-reset'), 1);
    now += 0;
    scheduler.runFrame(1 / 60);
    assert.equal(runs, 2, 'an explicit enable creates a fresh cancellable generation');
    scheduler.destroy();
});

test('profiler snapshots expose runtime, assets, render, event, network, phase, type, and instance metrics', () => {
    let now = 10;
    const scheduler = new ComponentScheduler({ now: () => now, budgets: generousBudgets });
    scheduler.registerTask({
        id: 'profile-task', instanceId: 'profile-instance', type: 'vfx', spaceId: 'gallery',
        phase: 'pre-render',
        cost: { gpu: 3 },
        run(context) {
            now += 0.75;
            context.reportUsage({
                assetLeases: 2,
                particles: 40,
                drawCalls: 3,
                gpu: 7,
                networkBytes: 128,
                networkMessages: 2,
                replication: {
                    status: 'authority', authorityOwner: 'owner-key',
                    authorityEpoch: 2, revision: 7, tick: 11,
                    latencyMs: 4, rejectedCommands: 1, divergence: 0
                },
                runtimeStatus: 'active'
            });
        }
    });
    scheduler.runFrame(1 / 60);
    const snapshot = scheduler.getProfilerSnapshot();
    const instance = snapshot.instances[0];
    assert.equal(instance.timing.lastMs, 0.75);
    assert.equal(instance.updateCount, 1);
    assert.equal(instance.assetLeases, 2);
    assert.equal(instance.particles, 40);
    assert.equal(instance.drawCalls, 3);
    assert.equal(instance.gpu, 7);
    assert.deepEqual(instance.network, { bytes: 128, messages: 2 });
    assert.deepEqual(instance.replication, {
        status: 'authority', authorityOwner: 'owner-key',
        authorityEpoch: 2, revision: 7, tick: 11,
        latencyMs: 4, rejectedCommands: 1, divergence: 0
    });
    assert.equal(snapshot.phases['pre-render'].lastUpdateCount, 1);
    assert.equal(snapshot.types[0].id, 'vfx');
    assert.equal(snapshot.spaces[0].id, 'gallery');
    assert.equal(snapshot.budgets.usage.global.gpu, 7,
        'reported GPU usage replaces the lower declaration in budget accounting');
    assert.equal(snapshot.frame.frameId, 1);
    scheduler.destroy();
});

test('exhausted CPU and reported GPU budgets throttle zero-estimate and under-declared work', () => {
    let now = 0;
    const calls = [];
    const scheduler = new ComponentScheduler({
        now: () => now,
        budgets: {
            instance: { cpuMs: 10, gpu: 10, events: 10, queue: 10 },
            type: { cpuMs: 10, gpu: 10, events: 10, queue: 10 },
            space: { cpuMs: 10, gpu: 10, events: 10, queue: 10 },
            global: { cpuMs: 1, gpu: 5, events: 10, queue: 10 },
            disableAfter: 5
        }
    });
    scheduler.registerTask({
        id: 'cpu-a', instanceId: 'cpu-a', type: 'probe', phase: 'update',
        stableKey: 'a', run() { calls.push('cpu-a'); now += 1; }
    });
    scheduler.registerTask({
        id: 'cpu-b', instanceId: 'cpu-b', type: 'probe', phase: 'update',
        stableKey: 'b', run() { calls.push('cpu-b'); }
    });
    scheduler.runFrame(1 / 60);
    assert.deepEqual(calls, ['cpu-a']);
    assert.equal(scheduler.getProfilerSnapshot().instances
        .find((entry) => entry.id === 'cpu-b').status, 'throttled');
    scheduler.destroy();

    const gpuScheduler = new ComponentScheduler({
        budgets: {
            instance: { cpuMs: 10, gpu: 10, events: 10, queue: 10 },
            type: { cpuMs: 10, gpu: 10, events: 10, queue: 10 },
            space: { cpuMs: 10, gpu: 10, events: 10, queue: 10 },
            global: { cpuMs: 10, gpu: 5, events: 10, queue: 10 },
            disableAfter: 5
        }
    });
    gpuScheduler.registerTask({
        id: 'gpu', instanceId: 'gpu', type: 'probe', phase: 'pre-render',
        cost: { gpu: 2 },
        run(context) { context.reportUsage({ gpu: 6 }); }
    });
    gpuScheduler.runFrame(1 / 60);
    assert.equal(gpuScheduler.getProfilerSnapshot().instances[0].status, 'throttled');
    assert.equal(gpuScheduler.getProfilerSnapshot().budgets.usage.global.gpu, 6);
    gpuScheduler.destroy();
});

test('async tasks do not overlap by default and successful runs reset fault streaks', async () => {
    let release;
    let calls = 0;
    let shouldFail = false;
    const scheduler = new ComponentScheduler({
        budgets: { ...generousBudgets, disableAfter: 2 }
    });
    scheduler.registerTask({
        id: 'async', instanceId: 'async', type: 'probe', phase: 'update', continuous: true,
        run() {
            calls++;
            if (shouldFail) throw new Error('transient');
            if (calls === 1) return new Promise((resolve) => { release = resolve; });
            return undefined;
        }
    });
    scheduler.runFrame(0);
    scheduler.runFrame(0);
    assert.equal(calls, 1, 'a pending promise blocks a second invocation');
    release();
    await Promise.resolve();
    await Promise.resolve();
    scheduler.runFrame(0);
    assert.equal(calls, 2);

    shouldFail = true;
    scheduler.runFrame(0);
    assert.equal(scheduler.getProfilerSnapshot().instances[0].status, 'error');
    shouldFail = false;
    scheduler.runFrame(0);
    assert.equal(scheduler.getProfilerSnapshot().instances[0].status, 'ready');
    shouldFail = true;
    scheduler.runFrame(0);
    assert.equal(scheduler.getProfilerSnapshot().instances[0].status, 'error',
        'a success between faults resets the consecutive-disable threshold');
    scheduler.destroy();
});

test('consecutive async rejections accumulate strikes and a fulfilled run resets them', async () => {
    const outcomes = ['reject', 'resolve', 'reject', 'reject'];
    const scheduler = new ComponentScheduler({
        budgets: { ...generousBudgets, disableAfter: 2 }
    });
    scheduler.registerTask({
        id: 'async-faults', instanceId: 'async-faults', type: 'probe', phase: 'update',
        continuous: true,
        async run() {
            if (outcomes.shift() === 'reject') throw new Error('async failure');
        }
    });

    scheduler.runFrame(0);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(scheduler.tasks.get('async-faults').faultStrikes, 1);

    scheduler.runFrame(0);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(scheduler.tasks.get('async-faults').faultStrikes, 0,
        'a fulfilled Promise resets the consecutive rejection streak');

    scheduler.runFrame(0);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(scheduler.tasks.get('async-faults').faultStrikes, 1);
    scheduler.runFrame(0);
    await Promise.resolve();
    await Promise.resolve();
    const taskStatus = scheduler.getTaskStatus('async-faults')[0];
    assert.equal(taskStatus.disabled, true);
    assert.equal(scheduler.getProfilerSnapshot().instances[0].errorCount, 3,
        'async rejections are included in profiler error attribution');
    scheduler.destroy();
});

test('a stale async fulfillment cannot clear replacement-generation faults', async () => {
    let resolveOld;
    let generation = 0;
    const scheduler = new ComponentScheduler({
        budgets: { ...generousBudgets, disableAfter: 2 }
    });
    scheduler.registerTask({
        id: 'stale-success', instanceId: 'stale-success', type: 'probe', phase: 'update',
        continuous: true,
        run() {
            generation++;
            if (generation === 1) return new Promise((resolve) => { resolveOld = resolve; });
            return Promise.reject(new Error('replacement failure'));
        }
    });
    scheduler.runFrame(0);
    scheduler.setEnabled('stale-success', false, 'replace-generation');
    scheduler.setEnabled('stale-success', true, 'replace-generation');
    scheduler.runFrame(0);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(scheduler.tasks.get('stale-success').faultStrikes, 1);

    resolveOld();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(scheduler.tasks.get('stale-success').faultStrikes, 1);
    assert.equal(scheduler.getTaskStatus('stale-success')[0].status, 'error');
    scheduler.destroy();
});

test('late async rejection from a disabled generation cannot fault its re-enabled replacement', async () => {
    let rejectOld;
    let generation = 0;
    const scheduler = new ComponentScheduler({ budgets: generousBudgets });
    const dispose = scheduler.registerTask({
        id: 'reenable', instanceId: 'reenable', type: 'probe', phase: 'update', continuous: true,
        run() {
            generation++;
            if (generation === 1) {
                return new Promise((_, reject) => { rejectOld = reject; });
            }
            return undefined;
        }
    });
    scheduler.runFrame(0);
    assert.equal(scheduler.setEnabled('reenable', false, 'test'), 1);
    assert.equal(scheduler.setEnabled('reenable', true, 'test'), 1);
    scheduler.runFrame(0);
    assert.equal(generation, 2);
    rejectOld(new Error('stale rejection'));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(scheduler.getProfilerSnapshot().instances[0].status, 'ready');
    assert.equal(dispose(), true, 'registration disposer remains valid across enable generations');
    scheduler.destroy();
});

test('explicit allowOverlap and owner carry-over are opt-in and owner cleanup is bounded', async () => {
    let release;
    let overlaps = 0;
    const scheduler = new ComponentScheduler({ budgets: generousBudgets });
    scheduler.registerTask({
        id: 'overlap', instanceId: 'overlap', type: 'probe', phase: 'update',
        continuous: true, allowOverlap: true,
        run() {
            overlaps++;
            return new Promise((resolve) => { release = resolve; });
        }
    });
    scheduler.registerTask({
        id: 'owned', instanceId: 'owned', type: 'plugin', phase: 'update',
        owner: 'ext.owner', run() {}
    });
    scheduler.runFrame(0);
    scheduler.runFrame(0);
    assert.equal(overlaps, 2);
    release();
    await Promise.resolve();

    const carried = scheduler.exportOwnedTasks();
    assert.equal(carried.length, 1);
    const replacement = new ComponentScheduler({ budgets: generousBudgets });
    assert.equal(replacement.restoreOwnedTasks(carried), 1);
    assert.ok(replacement.getTaskStatus('owned'));
    assert.equal(replacement.unregisterOwner('ext.owner'), true);
    assert.equal(replacement.getTaskStatus('owned'), null);
    replacement.destroy();
    scheduler.destroy();
});

test('replacement registration aborts stale work and old disposers cannot remove the reload', () => {
    const calls = [];
    let oldSignal = null;
    const scheduler = new ComponentScheduler({ budgets: generousBudgets });
    const disposeOld = scheduler.registerTask({
        id: 'reload-task', instanceId: 'component', type: 'plugin', phase: 'update',
        owner: 'ext.plugin',
        run(context) {
            oldSignal = context.signal;
            calls.push('old');
        }
    });
    scheduler.runFrame(0);
    const disposeNew = scheduler.registerTask({
        id: 'reload-task', instanceId: 'component', type: 'plugin', phase: 'update',
        owner: 'ext.plugin',
        replace: true,
        run() { calls.push('new'); }
    });
    assert.equal(oldSignal.aborted, true);
    assert.ok(scheduler.getTaskStatus('component'));
    assert.equal(disposeOld(), false, 'a stale generation disposer is harmless');
    scheduler.runFrame(0);
    assert.deepEqual(calls, ['old', 'new']);
    assert.equal(disposeNew(), true);
    assert.equal(disposeNew(), false);
    scheduler.runFrame(0);
    assert.deepEqual(calls, ['old', 'new']);
    scheduler.destroy();
});

test('replacement registration cannot take over another owner or component instance', () => {
    const calls = [];
    const scheduler = new ComponentScheduler({ budgets: generousBudgets });
    const disposeOriginal = scheduler.registerTask({
        id: 'shared-task', instanceId: 'component-a', type: 'plugin', phase: 'update',
        owner: 'ext.owner-a',
        run() { calls.push('original'); }
    });

    assert.throws(() => scheduler.registerTask({
        id: 'shared-task', instanceId: 'component-a', type: 'plugin', phase: 'update',
        owner: 'ext.owner-b', replace: true, run() { calls.push('wrong-owner'); }
    }), /cannot replace a task owned by another owner/);
    assert.throws(() => scheduler.registerTask({
        id: 'shared-task', instanceId: 'component-b', type: 'plugin', phase: 'update',
        owner: 'ext.owner-a', replace: true, run() { calls.push('wrong-instance'); }
    }), /cannot replace a task from another instance/);

    scheduler.runFrame(0);
    assert.deepEqual(calls, ['original'], 'rejected replacements leave the original task live');
    assert.ok(scheduler.getTaskStatus('component-a'));
    assert.equal(scheduler.getTaskStatus('component-b'), null);
    assert.equal(disposeOriginal(), true);
    scheduler.destroy();
});

test('a crowded layer runs everything more slowly instead of killing the tail', () => {
    // The reported failure: past the point where the shared pools are full,
    // admission walked the same stable order every frame, so the same tail was
    // refused every frame, took a strike every frame, and was permanently
    // disabled about 50ms after the space loaded — having never run once.
    let now = 0;
    const scheduler = new ComponentScheduler({ now: () => now });
    const runs = new Map();
    for (let index = 0; index < 200; index++) {
        const id = `obj-${String(index).padStart(3, '0')}`;
        runs.set(id, 0);
        scheduler.registerTask({
            id, instanceId: id, type: 'transform-animator', spaceId: '1',
            phase: 'update', continuous: true,
            run() { runs.set(id, runs.get(id) + 1); now += 0.05; }
        });
    }

    for (let frame = 0; frame < 30; frame++) scheduler.runFrame(1 / 60);

    const snapshot = scheduler.getProfilerSnapshot();
    assert.equal(snapshot.instances.filter((entry) => entry.disabled).length, 0,
        'contention for a shared pool never disables a component');
    assert.equal([...runs.values()].filter((count) => count === 0).length, 0,
        'every component gets a turn, none is starved out entirely');
    assert.equal([...runs.values()].some((count) => count >= 30), false,
        'and the budget still binds — nobody runs every frame');
    assert.ok(snapshot.budgets.usage.space['1'].cpuMs <= 12 + Number.EPSILON,
        'the space pool is still enforced');
    scheduler.destroy();
});

test('a deferred task keeps its strikes, its events and the time it is owed', () => {
    let now = 0;
    const deltas = [];
    const scheduler = new ComponentScheduler({
        now: () => now,
        budgets: {
            instance: { cpuMs: 10, gpu: 10, events: 10, queue: 10 },
            type: { cpuMs: 10, gpu: 10, events: 10, queue: 10 },
            space: { cpuMs: 10, gpu: 10, events: 10, queue: 10 },
            global: { cpuMs: 1, gpu: 10, events: 10, queue: 10 },
            disableAfter: 2
        }
    });
    scheduler.registerTask({
        id: 'hog', instanceId: 'hog', type: 'probe', phase: 'update',
        stableKey: 'a', continuous: true, run() { now += 1; }
    });
    scheduler.registerTask({
        id: 'quiet', instanceId: 'quiet', type: 'probe', phase: 'update',
        stableKey: 'b', continuous: true,
        run(context) { deltas.push(context.delta); }
    });

    // Frame 1 exhausts the shared global pool on 'hog', so 'quiet' is refused.
    scheduler.runFrame(1 / 60);
    assert.deepEqual(deltas, [], 'the refused task did not run');
    const deferred = scheduler.getProfilerSnapshot().instances
        .find((entry) => entry.id === 'quiet');
    assert.equal(deferred.status, 'throttled', 'and is reported as throttled');
    assert.equal(deferred.budgetStrikes, 0,
        'but takes no strike for losing a pool it shares with everyone');
    assert.equal(deferred.deferrals, 1, 'the deferral is counted for diagnosis');

    // Rotation puts it first next frame, and it is paid the time it missed so
    // its animation advances at the right speed rather than in slow motion.
    scheduler.runFrame(1 / 60);
    assert.equal(deltas.length, 1, 'the deferred task is served next frame');
    assert.ok(Math.abs(deltas[0] - 2 / 60) < 1e-9,
        'and advances by the time that actually passed for it');
    scheduler.destroy();
});

test('a component disabled for its own overspend returns on probation', () => {
    let now = 0;
    let cost = 2;
    let runs = 0;
    const scheduler = new ComponentScheduler({
        now: () => now,
        budgets: {
            instance: { cpuMs: 1, gpu: 100, events: 10, queue: 10 },
            type: { cpuMs: 100, gpu: 100, events: 10, queue: 10 },
            space: { cpuMs: 100, gpu: 100, events: 10, queue: 10 },
            global: { cpuMs: 100, gpu: 100, events: 10, queue: 10 },
            disableAfter: 2,
            probationFrames: 4,
            maxProbations: 3
        }
    });
    scheduler.registerTask({
        id: 'spike', instanceId: 'spike', type: 'expensive', phase: 'update',
        continuous: true, run() { runs++; now += cost; }
    });

    for (let frame = 0; frame < 3; frame++) scheduler.runFrame(1 / 60);
    assert.equal(scheduler.getProfilerSnapshot().instances[0].status, 'disabled',
        'a task that cannot fit inside its OWN budget is still contained');
    assert.equal(runs, 1);

    // One expensive first frame — a lazy mesh build, say — must not be a life
    // sentence: the component is re-measured, and this time it fits.
    cost = 0.1;
    const before = runs;
    for (let frame = 0; frame < 40; frame++) scheduler.runFrame(1 / 60);
    assert.ok(runs > before, 'probation re-admits it and it re-measures itself');
    assert.equal(scheduler.getProfilerSnapshot().instances[0].status, 'ready',
        'a component that now behaves is fully back');
    scheduler.destroy();
});

test('a genuine runaway re-dies on probation and stops trying', () => {
    let now = 0;
    const scheduler = new ComponentScheduler({
        now: () => now,
        budgets: {
            instance: { cpuMs: 1, gpu: 100, events: 10, queue: 10 },
            type: { cpuMs: 100, gpu: 100, events: 10, queue: 10 },
            space: { cpuMs: 100, gpu: 100, events: 10, queue: 10 },
            global: { cpuMs: 100, gpu: 100, events: 10, queue: 10 },
            disableAfter: 2,
            probationFrames: 2,
            maxProbations: 2
        }
    });
    let runs = 0;
    scheduler.registerTask({
        id: 'runaway', instanceId: 'runaway', type: 'expensive', phase: 'update',
        continuous: true, run() { runs++; now += 5; }
    });

    for (let frame = 0; frame < 400; frame++) scheduler.runFrame(1 / 60);
    assert.equal(scheduler.getProfilerSnapshot().instances[0].status, 'disabled',
        'it converges to off');
    assert.ok(runs <= 4,
        `a runaway gets a bounded number of retries, not one per frame (ran ${runs})`);
    scheduler.destroy();
});

test('fixed catch-up steps cannot spend the whole frame before update is offered any', () => {
    let now = 0;
    const calls = [];
    const scheduler = new ComponentScheduler({
        now: () => now,
        fixedStep: 1 / 60,
        budgets: {
            instance: { cpuMs: 100, gpu: 100, events: 10, queue: 10 },
            type: { cpuMs: 100, gpu: 100, events: 10, queue: 10 },
            space: { cpuMs: 100, gpu: 100, events: 10, queue: 10 },
            global: { cpuMs: 10, gpu: 100, events: 10, queue: 10 },
            disableAfter: 3
        }
    });
    scheduler.registerTask({
        id: 'physics', instanceId: 'physics', type: 'body', phase: 'fixed',
        continuous: true, run() { calls.push('fixed'); now += 2; }
    });
    scheduler.registerTask({
        id: 'animator', instanceId: 'animator', type: 'anim', phase: 'update',
        continuous: true, run() { calls.push('update'); now += 1; }
    });

    // A load hitch: five catch-up steps land in one frame.
    scheduler.runFrame(0.2);
    assert.ok(calls.includes('update'),
        'the update phase still gets served on a hitchy frame');
    assert.equal(scheduler.getProfilerSnapshot().instances
        .find((entry) => entry.id === 'animator').budgetStrikes, 0,
        'and takes no strike for the fixed phase having been busy');
    scheduler.destroy();
});

test('probation re-measures a component instead of judging it on the average that disabled it', () => {
    // The trap: profile.averageMs blends 1/60th of each run, so after a long
    // expensive spell one cheap probation run barely moves it. The stale
    // estimate then rejects the task WITHOUT running it, those rejections
    // spend the remaining probations, and a component that is now cheap dies
    // anyway.
    let now = 0;
    let cost = 3;
    const scheduler = new ComponentScheduler({
        now: () => now,
        budgets: {
            instance: { cpuMs: 1, gpu: 100, events: 10, queue: 10 },
            type: { cpuMs: 100, gpu: 100, events: 10, queue: 10 },
            space: { cpuMs: 100, gpu: 100, events: 10, queue: 10 },
            global: { cpuMs: 100, gpu: 100, events: 10, queue: 10 },
            disableAfter: 2,
            probationFrames: 2,
            maxProbations: 4
        }
    });
    let runs = 0;
    scheduler.registerTask({
        id: 'lazy', instanceId: 'lazy', type: 'expensive', phase: 'update',
        continuous: true, run() { runs++; now += cost; }
    });

    // Settle a high average over many runs, the way a component that is
    // expensive for a while genuinely would.
    for (let frame = 0; frame < 200; frame++) {
        scheduler.runFrame(1 / 60);
        if (scheduler.getTaskStatus('lazy')[0].disabled) scheduler.setEnabled('lazy', true);
    }
    assert.ok(scheduler.getProfilerSnapshot().instances[0].timing.averageMs > 1,
        'the recorded average is above the instance limit');

    // The expensive phase ends — a lazily built mesh is now cached, say.
    cost = 0.01;
    for (let frame = 0; frame < 200; frame++) scheduler.runFrame(1 / 60);

    const instance = scheduler.getProfilerSnapshot().instances[0];
    assert.notEqual(instance.status, 'disabled',
        'a component that became cheap is not left permanently disabled');
    const settled = runs;
    for (let frame = 0; frame < 30; frame++) scheduler.runFrame(1 / 60);
    assert.equal(runs - settled, 30, 'and is running every frame again');
    scheduler.destroy();
});
