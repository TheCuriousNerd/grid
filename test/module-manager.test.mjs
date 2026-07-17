import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import test from 'node:test';

import {
    computeCodeIntegrity,
    ModuleManager
} from '../src/core/ModuleManager.js';

if (!globalThis.crypto) {
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto });
}

function managerWithStorage(installed = []) {
    let stored = installed;
    const manager = new ModuleManager({ profileManager: null });
    manager.modules.set('core.storage', {
        api: {
            get: (key, fallback) => key === 'installedModules' ? stored : fallback,
            set: (key, value) => {
                assert.equal(key, 'installedModules');
                stored = value;
            }
        }
    });
    return { manager, getStored: () => stored };
}

test('source module integrity uses deterministic SHA-256 pins', async () => {
    assert.equal(
        await computeCodeIntegrity('hello'),
        'sha256-2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'
    );
});

test('loadOrReloadFromCode uses the rollback-aware reload path', async () => {
    const manager = new ModuleManager({ profileManager: null });
    let generation = 1;
    manager._prepareCode = async () => ({
        id: 'ext.iterative',
        def: { generation },
        integrity: `sha256-${String(generation).padStart(64, '0')}`,
        manifest: { id: 'ext.iterative', type: 'user', source: 'inline' }
    });

    await manager.loadOrReloadFromCode('first');
    assert.equal(manager.get('ext.iterative').generation, 1);

    generation = 2;
    await manager.loadOrReloadFromCode('second');
    assert.equal(manager.get('ext.iterative').generation, 2);

    generation = 3;
    manager._prepareCode = async () => ({
        id: 'ext.iterative',
        def: { generation, onLoad: () => { throw new Error('bad update'); } },
        integrity: `sha256-${String(generation).padStart(64, '0')}`,
        manifest: { id: 'ext.iterative', type: 'user', source: 'inline' }
    });
    const originalError = console.error;
    console.error = () => {};
    try {
        await assert.rejects(manager.loadOrReloadFromCode('broken'), /bad update/);
    } finally {
        console.error = originalError;
    }
    assert.equal(manager.get('ext.iterative').generation, 2,
        'failed source reload restores the previous live definition');
});

test('external source rejects a core target before evaluating top-level code', async () => {
    const manager = new ModuleManager({ profileManager: null });
    delete globalThis.__coreSourceMustNotRun;
    const code = 'globalThis.__coreSourceMustNotRun = true; export default {};';

    await assert.rejects(
        manager.loadFromCode(code, { id: 'core.ui', externalOnly: true }),
        /cannot replace|masquerade/i
    );

    assert.equal(globalThis.__coreSourceMustNotRun, undefined);
});

test('external source requires an explicit reviewed id before evaluation', async () => {
    const manager = new ModuleManager({ profileManager: null });
    delete globalThis.__unreviewedSourceMustNotRun;
    const code = 'globalThis.__unreviewedSourceMustNotRun = true; export default {};';

    await assert.rejects(
        manager.loadFromCode(code, { externalOnly: true }),
        /explicit id/i
    );

    assert.equal(globalThis.__unreviewedSourceMustNotRun, undefined);
});

test('installFromCode persists the reviewed bytes and pin by module id', async () => {
    const previous = [{ id: 'ext.keep', url: '/modules/keep.js' }];
    const { manager, getStored } = managerWithStorage(previous);
    const code = 'export default {};';
    const integrity = await computeCodeIntegrity(code);
    manager._prepareCode = async () => ({
        id: 'ext.generated',
        def: {},
        integrity,
        manifest: {
            id: 'ext.generated', type: 'user', source: 'inline',
            sourceType: 'code', integrity
        }
    });

    await manager.installFromCode(code, {
        id: 'ext.generated',
        artifact: { author: 'Module Studio' }
    });

    assert.deepEqual(getStored(), [
        previous[0],
        {
            id: 'ext.generated',
            kind: 'code',
            code,
            integrity,
            artifact: { author: 'Module Studio' }
        }
    ]);
    assert.equal(manager.getState('ext.generated'), 'active');
});

test('installFromCode leaves live and persisted state unchanged when persistence fails', async () => {
    const previous = [{ id: 'ext.generated', url: '/modules/old.js' }];
    let stored = previous;
    const manager = new ModuleManager({ profileManager: null });
    const original = { generation: 1 };
    manager.modules.set('core.storage', {
        api: {
            get: () => stored,
            set: () => false
        }
    });
    manager.modules.set('ext.generated', original);
    manager.manifests.set('ext.generated', { id: 'ext.generated', type: 'user' });
    manager.loadOrder.push('ext.generated');
    manager.states.set('ext.generated', 'active');
    manager._prepareCode = async () => ({
        id: 'ext.generated',
        def: { generation: 2 },
        integrity: `sha256-${'1'.repeat(64)}`,
        manifest: { id: 'ext.generated', type: 'user', source: 'inline' }
    });

    await assert.rejects(
        manager.installFromCode('reviewed', { id: 'ext.generated' }),
        /could not persist/i
    );

    assert.equal(manager.get('ext.generated'), original);
    assert.equal(stored, previous);
});

test('installFromCode restores the prior record when live loading fails', async () => {
    const previous = [{ id: 'ext.keep', url: '/modules/keep.js' }];
    const { manager, getStored } = managerWithStorage(previous);
    manager._prepareCode = async () => ({
        id: 'ext.broken',
        def: { onLoad: () => { throw new Error('broken reviewed module'); } },
        integrity: `sha256-${'2'.repeat(64)}`,
        manifest: { id: 'ext.broken', type: 'user', source: 'inline' }
    });

    await assert.rejects(
        manager.installFromCode('reviewed', { id: 'ext.broken' }),
        /broken reviewed module/
    );

    assert.deepEqual(getStored(), previous);
    assert.equal(manager.has('ext.broken'), false);
});

test('space lifecycle hooks use deterministic order and isolate failures', async () => {
    const manager = new ModuleManager({ profileManager: null });
    const calls = [];
    const errors = [];
    manager.on('module:error', (event) => errors.push(event));
    await manager.loadModule('ext.first', {
        onSpaceLeave: async (space) => calls.push(`leave:first:${space.id}`),
        onSpaceEnter: async (space) => calls.push(`enter:first:${space.id}`)
    });
    await manager.loadModule('ext.second', {
        onSpaceLeave: () => {
            calls.push('leave:second:home');
            throw new Error('leave failure');
        },
        onSpaceEnter: async (space) => calls.push(`enter:second:${space.id}`)
    });

    const originalError = console.error;
    console.error = () => {};
    try {
        await manager.notifySpaceLeave({ id: 'home' });
        await manager.notifySpaceEnter({ id: 'home' });
    } finally {
        console.error = originalError;
    }

    assert.deepEqual(calls, [
        'leave:second:home',
        'leave:first:home',
        'enter:first:home',
        'enter:second:home'
    ]);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].id, 'ext.second');
    assert.equal(errors[0].phase, 'space-leave');

    await manager.setEnabled('ext.second', false);
    calls.length = 0;
    await manager.notifySpaceLeave({ id: 'studio' });
    await manager.notifySpaceEnter({ id: 'studio' });
    assert.deepEqual(calls, [
        'leave:first:studio',
        'enter:first:studio'
    ], 'disabled modules stay paused across space transitions');
});

test('installed source integrity mismatch fails closed before evaluation', async () => {
    const code = 'globalThis.__mustNotRun = true; export default {};';
    const { manager } = managerWithStorage([{
        id: 'ext.tampered',
        kind: 'code',
        code,
        integrity: `sha256-${'0'.repeat(64)}`
    }]);
    const errors = [];
    manager.on('module:error', (event) => errors.push(event));
    const originalError = console.error;
    console.error = () => {};
    try {
        await manager.loadInstalled();
    } finally {
        console.error = originalError;
    }

    assert.equal(manager.has('ext.tampered'), false);
    assert.equal(globalThis.__mustNotRun, undefined);
    assert.equal(errors.length, 1);
    assert.match(errors[0].error.message, /integrity mismatch/);
    assert.equal(errors[0].phase, 'install-load');
});

test('loadInstalled supports pinned source records and legacy URL records', async () => {
    const code = 'export const manifest = { id: "ext.pinned" }; export default {};';
    const integrity = await computeCodeIntegrity(code);
    const { manager } = managerWithStorage([
        { id: 'ext.pinned', kind: 'code', code, integrity },
        { id: 'ext.legacy', url: '/modules/legacy.js' }
    ]);
    const calls = [];
    manager.loadOrReloadFromCode = async (source, options) => calls.push({
        kind: 'code', source, options
    });
    manager.loadFromURL = async (url, options) => calls.push({ kind: 'url', url, options });

    await manager.loadInstalled();

    assert.deepEqual(calls, [
        {
            kind: 'code', source: code,
            options: { id: 'ext.pinned', integrity, externalOnly: true }
        },
        { kind: 'url', url: '/modules/legacy.js', options: { id: 'ext.legacy' } }
    ]);
});
