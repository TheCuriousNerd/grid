// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import helloGridDefinition from '../public/modules/hello-grid.js';

function makeInstance(properties = {}) {
    return Object.assign(Object.create(helloGridDefinition), properties);
}

test('Hello Grid re-tracks marked cubes when undo redo respawns them', () => {
    const instance = makeInstance({ spawnedIds: new Set() });
    const entity = {
        id: 'hello-cube',
        data: { helloGridExample: true }
    };

    instance._trackExampleEntity(entity);
    assert.deepEqual([...instance.spawnedIds], ['hello-cube']);

    // entity:removed drops the id; the entity:spawned listener calls the same
    // helper when redo recreates the marked snapshot.
    instance.spawnedIds.delete(entity.id);
    instance._trackExampleEntity(entity);
    assert.deepEqual([...instance.spawnedIds], ['hello-cube']);

    instance._trackExampleEntity({
        id: 'ordinary-cube',
        data: { helloGridExample: false }
    });
    assert.equal(instance.spawnedIds.has('ordinary-cube'), false);
});

test('Hello Grid cleanup falls back only for its marked example entities', async () => {
    const marked = {
        id: 'hello-cube',
        data: { helloGridExample: true }
    };
    const entities = new Map([[marked.id, marked]]);
    const rawRemovals = [];
    const entityApi = {
        get: (id) => entities.get(id),
        remove: (id, options) => {
            rawRemovals.push([id, options]);
            entities.delete(id);
        }
    };
    const instance = makeInstance({
        spawnedIds: new Set([marked.id]),
        grid: {
            modules: {
                get(id) {
                    if (id === 'core.entities') return { api: entityApi };
                    if (id === 'core.ui') {
                        return { api: { removeEntity: () => false } };
                    }
                    return null;
                }
            }
        }
    });

    assert.equal(await instance._removeExampleEntity(marked.id, 'cleanup'), true);
    assert.deepEqual(rawRemovals, [[marked.id, { reason: 'hello-grid-cleanup' }]]);
    assert.equal(instance.spawnedIds.has(marked.id), false);

    const unrelated = {
        id: 'reused-id',
        data: { helloGridExample: false }
    };
    entities.set(unrelated.id, unrelated);
    instance.spawnedIds.add(unrelated.id);
    assert.equal(await instance._removeExampleEntity(unrelated.id, 'cleanup'), false);
    assert.equal(entities.get(unrelated.id), unrelated);
    assert.equal(instance.spawnedIds.has(unrelated.id), false);
});

test('Hello Grid resolves the live Console API after an async command', async () => {
    const oldLogs = [];
    const liveLogs = [];
    let consoleApi = { log: (...args) => oldLogs.push(args) };
    const instance = makeInstance({
        grid: {
            modules: {
                get: (id) => id === 'core.console' ? { api: consoleApi } : null
            }
        },
        async spawnRing() {
            consoleApi = { log: (...args) => liveLogs.push(args) };
            return 2;
        }
    });

    await instance._runConsoleCommand(['ring']);

    assert.deepEqual(oldLogs, []);
    assert.deepEqual(liveLogs, [['Hello Grid created 2 cubes', '#86efac']]);
});

test('Hello Grid cancels and removes a cube that lands during teardown', async () => {
    const hadWindow = Object.hasOwn(globalThis, 'window');
    const previousWindow = globalThis.window;
    class Vector3 {}
    globalThis.window = { THREE: { Vector3 } };

    try {
        let resolveSpawn;
        const spawnResult = new Promise((resolve) => {
            resolveSpawn = resolve;
        });
        const entities = new Map();
        const entityApi = {
            get: (id) => entities.get(id),
            remove: (id) => entities.delete(id)
        };
        const uiApi = {
            spawnEntityFromData: () => spawnResult,
            removeEntity: () => false,
            showNotification: () => {}
        };
        const scene = {
            camera: {
                position: { x: 0, y: 1, z: 0 },
                getWorldDirection(vector) {
                    Object.assign(vector, { x: 0, y: 0, z: -1 });
                    return vector;
                }
            }
        };
        const instance = makeInstance({
            spawnedIds: new Set(),
            disposed: false,
            _spawnGeneration: 0,
            ctx: { signal: { aborted: false } },
            grid: {
                modules: {
                    get(id) {
                        if (id === 'core.ui') return { api: uiApi };
                        if (id === 'core.scene') return scene;
                        if (id === 'core.entities') return { api: entityApi };
                        return null;
                    }
                }
            },
            _preferences: () => ({ accent: 'violet' })
        });

        const pending = instance.spawnRing();
        instance.disposed = true;
        const lateEntity = {
            id: 'late-cube',
            data: { helloGridExample: true }
        };
        entities.set(lateEntity.id, lateEntity);
        resolveSpawn(lateEntity);

        assert.equal(await pending, null);
        assert.equal(entities.has(lateEntity.id), false);
        assert.equal(instance.spawnedIds.has(lateEntity.id), false);
    } finally {
        if (hadWindow) globalThis.window = previousWindow;
        else delete globalThis.window;
    }
});

test('Hello Grid invalidates pending spawns before leaving their source space', async () => {
    const calls = [];
    const instance = makeInstance({
        _spawnGeneration: 4,
        async _removeSpawnedEntities(label) {
            calls.push(label);
        }
    });

    await instance.onSpaceLeave();

    assert.equal(instance._spawnGeneration, 5);
    assert.deepEqual(calls, ['Remove Hello Grid example']);
});
