// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { ComponentProfilerWindow } from '../src/modules/core/components/ComponentProfilerWindow.js';

function schedulerSnapshot() {
    return {
        clock: { paused: false, timeScale: 1 },
        frame: { frameId: 3 },
        budgets: { usage: { global: { cpuMs: 0.25 } } },
        eventQueues: { queued: 0 },
        phases: {},
        instances: []
    };
}

function renderHarness(replicationSnapshot) {
    let components = {
        api: {
            getComponentProfilerSnapshot: () => schedulerSnapshot(),
            getReplicationDiagnostics: () => replicationSnapshot
        }
    };
    const grid = {
        modules: {
            get(id) {
                return id === 'core.components' ? components : null;
            }
        }
    };
    const profiler = new ComponentProfilerWindow(grid, () => schedulerSnapshot());
    const body = { innerHTML: '' };
    const root = {
        isConnected: true,
        _parts: { pause: {}, scale: {}, summary: {}, body }
    };
    return {
        body,
        profiler,
        render: () => profiler._render(root),
        replaceComponents(next) {
            components = next;
        }
    };
}

function runtime(overrides = {}) {
    return {
        key: 'runtime-key',
        identity: {
            layerOwner: 'layer-owner',
            layerId: 7,
            targetKind: 'object',
            targetId: 'target-1',
            componentId: 'component-1'
        },
        mode: 'authoritative-runtime',
        role: 'authority',
        status: 'ready',
        authorityOwner: 'authority-owner',
        authorityEpoch: 2,
        tick: 30,
        revision: 9,
        latencyMs: 14,
        rejectedCommands: 4,
        divergence: 0.125,
        bandwidth: {
            sentMessages: 12,
            receivedMessages: 34,
            sentBytes: 1536,
            receivedBytes: 4096
        },
        queues: { gaps: 1, interpolation: 2, predictions: 3 },
        diagnostics: { lastError: 'latest failure' },
        ...overrides
    };
}

test('runtime replication renders every requested metric in deterministic target order', () => {
    const first = runtime({
        key: 'second',
        identity: {
            layerOwner: 'owner-b', layerId: 8, targetKind: 'space',
            targetId: '8', componentId: 'component-b'
        }
    });
    const second = runtime({
        key: 'first',
        identity: {
            layerOwner: 'owner-a', layerId: 7, targetKind: 'object',
            targetId: '<target-a>', componentId: '<component-a>'
        },
        diagnostics: { lastError: '<script>unsafe()</script>' }
    });
    const harness = renderHarness({ runtimes: [first, second] });

    harness.render();

    const output = harness.body.innerHTML;
    assert.ok(output.includes('Runtime replication'));
    assert.ok(output.indexOf('&lt;component-a&gt;') < output.indexOf('component-b'));
    assert.ok(output.includes('authoritative-runtime'));
    assert.ok(output.includes('authority · ready'));
    assert.ok(output.includes('authority-owner'));
    assert.ok(output.includes('e2 · t30 · r9'));
    assert.ok(output.includes('14 ms'));
    assert.ok(output.includes('12 / 34'));
    assert.ok(output.includes('1.5 KB / 4.0 KB'));
    assert.ok(output.includes('4 / 0.13'));
    assert.ok(output.includes('1 / 2 / 3'));
    assert.ok(output.includes('&lt;script&gt;unsafe()&lt;/script&gt;'));
    assert.equal(output.includes('<script>unsafe()</script>'), false);
    assert.equal(output.match(/data-runtime-replication-row/g)?.length, 2);
});

test('runtime replication has a clear empty state', () => {
    const harness = renderHarness({ global: {}, runtimes: [] });

    harness.render();

    assert.ok(harness.body.innerHTML.includes('No replicated component runtimes.'));
    assert.equal(harness.body.innerHTML.includes('data-runtime-replication-row='), false);
});

test('malformed replication snapshots stay bounded and live module replacement clears stale rows', () => {
    const harness = renderHarness({
        runtimes: [null, 42, [], {
            identity: { componentId: 'partial-component', targetId: { invalid: true } },
            bandwidth: null,
            queues: 'invalid',
            diagnostics: { lastError: { invalid: true } }
        }]
    });

    assert.doesNotThrow(() => harness.render());
    assert.ok(harness.body.innerHTML.includes('partial-component'));
    assert.ok(harness.body.innerHTML.includes('unknown target unknown'));
    assert.equal(harness.body.innerHTML.includes('[object Object]'), false);
    assert.equal(harness.body.innerHTML.match(/data-runtime-replication-row/g)?.length, 1);

    let liveCalls = 0;
    harness.replaceComponents({
        api: {
            getComponentProfilerSnapshot: () => schedulerSnapshot(),
            getReplicationDiagnostics() {
                liveCalls += 1;
                return liveCalls === 1
                    ? { runtimes: [runtime({ identity: { componentId: 'fresh-component' } })] }
                    : { runtimes: [] };
            }
        }
    });
    harness.render();
    assert.ok(harness.body.innerHTML.includes('fresh-component'));
    assert.equal(harness.body.innerHTML.includes('partial-component'), false);
    harness.render();
    assert.ok(harness.body.innerHTML.includes('No replicated component runtimes.'));
    assert.equal(harness.body.innerHTML.includes('fresh-component'), false);
    assert.equal(liveCalls, 2);

    harness.replaceComponents({
        api: {
            getComponentProfilerSnapshot: () => schedulerSnapshot(),
            getReplicationDiagnostics: () => ({ runtimes: 'not-an-array' })
        }
    });
    assert.doesNotThrow(() => harness.render());
    assert.ok(harness.body.innerHTML.includes('No replicated component runtimes.'));
});
