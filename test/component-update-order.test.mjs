// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';

import { ComponentRuntimeManager } from '../src/modules/core/components/ComponentRuntimeManager.js';

function frameRecord(name, priority, order) {
    return {
        destroyed: false,
        component: { id: name, enabled: true },
        generation: 1,
        runtime: {
            ...(priority === undefined ? {} : { updatePriority: priority }),
            updateFrame() { order.push(name); }
        },
        status: { state: 'ready', message: '' }
    };
}

test('component frame priorities are deterministic and stable within equal phases', () => {
    const order = [];
    const records = [
        frameRecord('collider-first-authored', 100, order),
        frameRecord('animator-a', undefined, order),
        frameRecord('volume', 100, order),
        frameRecord('attachment', 50, order),
        frameRecord('animator-b', 0, order),
        frameRecord('billboard', 75, order),
        frameRecord('invalid-priority-uses-default', 'later-ish', order)
    ];
    const manager = Object.create(ComponentRuntimeManager.prototype);
    manager.updating = new Set(records);

    manager.update(1 / 60);

    assert.deepEqual(order, [
        'animator-a',
        'animator-b',
        'invalid-priority-uses-default',
        'attachment',
        'billboard',
        'collider-first-authored',
        'volume'
    ]);
    assert.deepEqual([...manager.updating], records,
        'scheduling does not rewrite the stable runtime registry order');
});

test('equal-priority runtimes follow authored order after Set reinsertion', () => {
    const order = [];
    const first = frameRecord('animator-first', 0, order);
    const second = frameRecord('animator-second', 0, order);
    const host = {
        key: 'object:animated',
        components: [first.component, second.component]
    };
    first.host = host;
    second.host = host;

    const manager = Object.create(ComponentRuntimeManager.prototype);
    manager.hosts = new Map([[host.key, host]]);
    manager.updating = new Set([first, second]);
    // Disabling and re-enabling the first runtime removes and re-adds its
    // record, reversing Set order without changing the authored cards.
    manager.updating.delete(first);
    manager.updating.add(first);
    assert.deepEqual([...manager.updating], [second, first]);

    manager.update(1 / 60);

    assert.deepEqual(order, ['animator-first', 'animator-second']);
    assert.deepEqual([...manager.updating], [second, first],
        'frame sorting does not mutate the runtime registry');
});
