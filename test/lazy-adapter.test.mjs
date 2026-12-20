// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { Lazy } = require('lazy-val');

test('all Electron consumers resolve the checked-in Grid adapter', () => {
    const lock = require('../package-lock.json').packages;
    const keys = Object.keys(lock).filter(key => key.endsWith('node_modules/lazy-val'));
    assert.deepEqual(keys, ['node_modules/lazy-val']);
    assert.equal(lock[keys[0]].resolved, 'file:packages/lazy-val');
    assert.deepEqual(readFileSync(require.resolve('lazy-val')),
        readFileSync(new URL('../packages/lazy-val/index.cjs', import.meta.url)));
    const consumers = Object.keys(lock).filter(key => key && lock[key].dependencies?.['lazy-val']);
    assert.ok(consumers.includes('node_modules/electron-updater'));
    for (const key of consumers) {
        const from = createRequire(new URL('../' + key + '/package.json', import.meta.url));
        assert.equal(from.resolve('lazy-val'), require.resolve('lazy-val'), key);
    }
});

test('defer evaluation, cache falsy results, and accept explicit assignment at any time', () => {
    for (const value of [undefined, null, false, 0, '']) {
        let calls = 0;
        const deferred = new Lazy(() => { calls++; return value; });
        assert.equal(deferred.hasValue, false);
        assert.equal(calls, 0);
        assert.equal(deferred.value, value);
        assert.equal(deferred.hasValue, true);
        assert.equal(deferred.value, value);
        assert.equal(calls, 1);
        deferred.value = 42;
        assert.equal(deferred.value, 42);
    }
    const overridden = new Lazy(() => assert.fail('factory should be bypassed'));
    overridden.value = undefined;
    assert.equal(overridden.hasValue, true);
    assert.equal(overridden.value, undefined);
});

test('retry synchronous throws but retain a returned promise even after rejection', async () => {
    let calls = 0;
    const deferred = new Lazy(() => {
        if (++calls === 1) throw Error('sync');
        return Promise.reject(Error('async'));
    });
    assert.throws(() => deferred.value, /sync/);
    assert.equal(deferred.hasValue, false);
    const result = deferred.value;
    assert.equal(result, deferred.value);
    await assert.rejects(result, /async/);
    assert.equal(result, deferred.value);
    assert.equal(calls, 2);
});

test('real AppUpdater shares pending reads, resets configuration and keeps its staging ID', async () => {
    const { AppUpdater } = require('electron-updater/out/AppUpdater');
    const app = new AppUpdater(null, { version: '1.0.0' });
    let reads = 0;
    app.loadUpdateConfig = async () => ({ generation: ++reads });
    app.getOrCreateStagingUserId = async () => 'test-staging-id';
    assert.equal(app.configOnDisk.hasValue, false);
    assert.equal(app.stagingUserIdPromise.hasValue, false);
    const id = app.stagingUserIdPromise.value;
    const pending = app.configOnDisk.value;
    assert.equal(pending, app.configOnDisk.value);
    assert.deepEqual(await pending, { generation: 1 });
    app.updateConfigPath = 'another-test-config.yml';
    assert.equal(app.configOnDisk.hasValue, false);
    assert.deepEqual(await app.configOnDisk.value, { generation: 2 });
    assert.equal(app.stagingUserIdPromise.value, id);
    assert.equal(await id, 'test-staging-id');
});
