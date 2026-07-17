import assert from 'node:assert/strict';
import test from 'node:test';

import {
    describeRecoveryCompletion,
    MissingFilesWindow
} from '../src/modules/core/files/MissingFilesWindow.js';

function gridHarness({ windows = [], owner = 'local-owner', createWindow = null } = {}) {
    const windowManager = { windows: new Set(windows) };
    const ui = {
        windowManager,
        api: {
            createWindow: createWindow || (() => null),
            showNotification() {}
        }
    };
    return {
        grid: {
            modules: {
                get(id) {
                    if (id === 'core.ui') return ui;
                    if (id === 'core.users') {
                        return { api: { getCurrentUser: () => owner ? { publicKey: owner } : null } };
                    }
                    return null;
                }
            }
        },
        ui,
        windowManager
    };
}

test('missing-file finder refuses foreign or ownerless placed windows', () => {
    const { grid } = gridHarness();
    const finder = new MissingFilesWindow(grid);

    assert.equal(finder._buildOptions({ owner: 'another-user' }), null);
    assert.equal(finder._buildOptions({}, {
        adopting: true,
        entity: { data: { owner: 'local-owner' } }
    }), null);
    assert.equal(finder._buildOptions({ owner: 'local-owner' }, {
        adopting: true,
        entity: { data: { owner: 'another-user' } }
    }), null);
});

test('missing-file finder activates its existing desktop window', () => {
    let activations = 0;
    const existing = {
        kind: 'missing-file-finder',
        entityId: null,
        activate() { activations++; }
    };
    const { grid } = gridHarness({ windows: [existing] });
    const finder = new MissingFilesWindow(grid);

    assert.equal(finder.open(), existing);
    assert.equal(activations, 1);
});

test('missing-file finder serializes only its owner when opened', (t) => {
    const previousWindow = globalThis.window;
    globalThis.window = { innerWidth: 1200 };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });

    let created = null;
    const { grid } = gridHarness({
        createWindow(options) {
            created = options;
            return { options };
        }
    });
    const finder = new MissingFilesWindow(grid);
    finder._buildOptions = () => ({ title: 'Find Missing Files', content: {} });

    const opened = finder.open();
    assert.ok(opened);
    assert.equal(created.kind, 'missing-file-finder');
    assert.deepEqual(created.params, { owner: 'local-owner' });
    assert.deepEqual(Object.keys(created.params), ['owner']);
});

test('missing-file finder distinguishes no match from a matched file that failed to store', () => {
    assert.deepEqual(describeRecoveryCompletion({
        restoredCount: 0,
        matchedCount: 1,
        failed: [{ hash: 'a'.repeat(64) }]
    }), {
        error: true,
        text: 'Found 1 exact match, but Grid could not store it. Check local storage and try again.'
    });
    assert.deepEqual(describeRecoveryCompletion({
        restoredCount: 1,
        matchedCount: 2,
        failed: [{ hash: 'b'.repeat(64) }]
    }), {
        error: true,
        text: 'Restored 1 missing file; 1 exact match could not be stored.'
    });
    assert.deepEqual(describeRecoveryCompletion({ matchedCount: 0 }), {
        error: false,
        text: 'No exact matches were found in that folder.'
    });
});
