// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    describeMissingRemoval,
    describeRecoveryCompletion,
    MissingFilesWindow
} from '../src/modules/core/files/MissingFilesWindow.js';
import CoreFiles from '../src/modules/core/files/index.js';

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
    const refreshes = [];
    const existing = {
        kind: 'missing-file-finder',
        entityId: null,
        activate() { activations++; }
    };
    const { grid } = gridHarness({ windows: [existing] });
    const finder = new MissingFilesWindow(grid);
    finder._roots.add({
        _refreshMissingFileFinder: (options) => refreshes.push(options)
    });

    assert.equal(finder.open(), existing);
    assert.equal(activations, 1);
    assert.deepEqual(refreshes, [{ verifyReferences: true }]);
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
    let runtimeOptions = null;
    finder._buildOptions = (_params, _context, runtime) => {
        runtimeOptions = runtime;
        return { title: 'Find Missing Files', content: {} };
    };

    const opened = finder.open();
    assert.ok(opened);
    assert.deepEqual(runtimeOptions, { verifyReferences: true });
    assert.equal(created.kind, 'missing-file-finder');
    assert.deepEqual(created.params, { owner: 'local-owner' });
    assert.deepEqual(Object.keys(created.params), ['owner']);
});

test('missing-file finder opens only after missing entries are detected', async (t) => {
    const previousWindow = globalThis.window;
    globalThis.window = { innerWidth: 1200 };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });
    let created = 0;
    const { grid } = gridHarness({
        createWindow() {
            created++;
            return { created };
        }
    });
    const finder = new MissingFilesWindow(grid);
    let runtimeOptions = null;
    finder._buildOptions = (_params, _context, runtime) => {
        runtimeOptions = runtime;
        return { title: 'Find Missing Files', content: {} };
    };

    assert.equal(await finder.openIfMissing(async () => []), null);
    assert.equal(created, 0);
    assert.deepEqual(await finder.openIfMissing(async () => [{ hash: 'a'.repeat(64) }]), {
        created: 1
    });
    assert.equal(created, 1);
    assert.deepEqual(runtimeOptions, { verifyReferences: false },
        'startup detection opens a passive view without probing retained paths');
});

test('files module checks after space entry and auto-opens the finder at most once', async () => {
    const module = Object.create(CoreFiles);
    let checks = 0;
    let opens = 0;
    const options = [];
    module.manager = {
        async listMissingFiles(value) {
            checks++;
            options.push(value);
            return [{ hash: 'b'.repeat(64) }];
        }
    };
    module.missingFilesWindow = {
        async openIfMissing(listMissingFiles) {
            const missing = await listMissingFiles();
            if (!missing.length) return null;
            opens++;
            return { kind: 'missing-file-finder' };
        }
    };
    module._missingFinderAutoOpened = false;
    module._missingFinderCheckInFlight = false;

    module.onSpaceEnter();
    await new Promise((resolve) => setImmediate(resolve));
    module.onSpaceEnter();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(checks, 1);
    assert.equal(opens, 1);
    assert.deepEqual(options, [{ verifyReferences: false }]);
    assert.equal(module._missingFinderAutoOpened, true);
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

test('missing-file removal reports Inventory cleanup and remaining non-Inventory usages', () => {
    assert.deepEqual(describeMissingRemoval({
        deleted: 0,
        removedInventoryItems: 1,
        impact: [{ usages: [
            { kind: 'inventory', label: 'Inventory — photo.png' },
            { kind: 'space', label: 'Studio — Wall Photo' }
        ] }]
    }), {
        error: false,
        text: 'Removed 1 Inventory item. 1 other usage still needs recovery.'
    });
    assert.deepEqual(describeMissingRemoval({
        deleted: 0,
        removedInventoryItems: 0,
        removedGridReferences: 2,
        remainingUsages: [],
        impact: [{ usages: [
            { kind: 'world-save', label: 'World save — Older Home' },
            { kind: 'world-save', label: 'World save — Current Home' }
        ] }]
    }), {
        error: false,
        text: 'Removed 2 saved references. The file no longer appears in Missing Files.'
    });
    assert.deepEqual(describeMissingRemoval({
        deleted: 0,
        removedInventoryItems: 0,
        impact: [{ usages: [{ kind: 'space', label: 'Studio — Wall Photo' }] }]
    }), {
        error: true,
        text: 'No local data or Inventory item was available to remove. 1 space, Prefab, or world-save usage still needs recovery.'
    });
    assert.deepEqual(describeMissingRemoval({
        deleted: 0,
        removedInventoryItems: 0,
        results: [{ success: false, error: 'This file is still used by another profile' }],
        impact: [{ usages: [{ kind: 'inventory' }] }]
    }), {
        error: true,
        text: 'This file is still used by another profile'
    });
});
