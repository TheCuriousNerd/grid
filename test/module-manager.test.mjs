import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import test from 'node:test';

import {
    computeCodeIntegrity,
    ESSENTIAL_MODULES,
    ModuleManager
} from '../src/core/ModuleManager.js';
import { ModuleContext, createScopedGrid } from '../src/core/ModuleContext.js';

if (!globalThis.crypto) {
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto });
}

function managerWithStorage(installed = [], disabled = []) {
    const store = new Map([
        ['installedModules', installed],
        ['disabledModules', disabled]
    ]);
    const writes = []; // every attempted set(), including failed ones
    const failWrites = new Set(); // keys whose set() reports failure
    const manager = new ModuleManager({ profileManager: null });
    manager.modules.set('core.storage', {
        api: {
            get: (key, fallback) => store.has(key) ? store.get(key) : fallback,
            set: (key, value) => {
                writes.push({ key, value });
                if (failWrites.has(key)) return false;
                store.set(key, value);
            },
            remove: (key) => store.delete(key)
        }
    });
    return {
        manager,
        getStored: (key = 'installedModules') => store.get(key),
        writes,
        failWrites
    };
}

function disabledWrites(writes) {
    return writes.filter((write) => write.key === 'disabledModules');
}

function installedWrites(writes) {
    return writes.filter((write) => write.key === 'installedModules');
}

const updateCode = version => `export const manifest={id:'ext.updatable',version:'${version}'};export default {};`;

test('reviewed updates preserve paused state, disable flags, saved data and the runtime slot', async () => {
    const oldCode = updateCode('1.0.0');
    const code = updateCode('1.10.0');
    const integrity = await computeCodeIntegrity(code);
    const oldEntry = { id: 'ext.updatable', kind: 'code', code: oldCode, version: '1.0.0',
        integrity: await computeCodeIntegrity(oldCode), updateSource: { url: 'https://example.com/module.js' } };
    for (const paused of [false, true]) {
        const { manager, getStored } = managerWithStorage([oldEntry], paused ? ['ext.updatable'] : []);
        await manager.loadModule('ext.before', {});
        await manager.loadModule('ext.updatable', { generation: 1 }, { version: '1.0.0' });
        await manager.loadModule('ext.after', {});
        if (paused) await manager.setEnabled('ext.updatable', false);
        manager.get('core.storage').api.set('ext.updatable:settings', { keep: true });
        manager._prepareCode = async () => ({ id: 'ext.updatable', def: { generation: 2 }, integrity,
            manifest: { id: 'ext.updatable', version: '1.10.0', source: 'inline', integrity } });
        await manager.installFromCode(code, { id: 'ext.updatable', integrity, update: true,
            expectedInstall: JSON.stringify(manager.getInstalled()[0]), updateSource: oldEntry.updateSource });
        assert.equal(manager.get('ext.updatable').generation, 2);
        assert.equal(manager.getState('ext.updatable'), paused ? 'disabled' : 'active');
        assert.deepEqual(manager.getDisabledIds(), paused ? ['ext.updatable'] : []);
        assert.deepEqual(manager.loadOrder, ['ext.before', 'ext.updatable', 'ext.after']);
        assert.equal(getStored()[0].version, '1.10.0');
        assert.equal(getStored()[0].code, code);
        assert.deepEqual(getStored()[0].updateSource, oldEntry.updateSource);
        assert.deepEqual(manager.get('core.storage').api.get('ext.updatable:settings'), { keep: true });
    }
});

test('stopped and boot-disabled updates persist new bytes without evaluating or starting the module', async () => {
    const code = updateCode('2.0.0');
    for (const disabled of [false, true]) {
        const previous = { id: 'ext.updatable', url: '/modules/module.js', version: '1.0.0',
            dependencies: ['ext.base'], loadAfter: ['ext.base'], dataLifecycle: true };
        const { manager, getStored } = managerWithStorage([previous], disabled ? ['ext.updatable'] : []);
        manager._prepareCode = () => assert.fail('a stopped update must not import the code');
        await manager.installFromCode(code, { id: 'ext.updatable', integrity: await computeCodeIntegrity(code),
            update: true, expectedInstall: JSON.stringify(previous), updateSource: { url: previous.url } });
        assert.equal(manager.has('ext.updatable'), false);
        assert.equal(getStored()[0].version, '2.0.0');
        assert.equal(getStored()[0].code, code);
        assert.equal(getStored()[0].loadAfter, undefined, 'removed ordering hints must not carry over from the old source');
        assert.equal(getStored()[0].dependencies, undefined);
        assert.equal(getStored()[0].dataLifecycle, undefined);
        assert.deepEqual(manager.getDisabledIds(), disabled ? ['ext.updatable'] : []);
    }
});

test('staged updates read literal dependency arrays and constant string values without importing source', async () => {
    const previous = { id: 'ext.updatable', version: '1.0.0', url: '/old.js' };
    const { manager, getStored } = managerWithStorage([previous,
        { id: 'ext.base', version: '1.0.0', url: '/base.js' }]);
    const code = `const BASE='ext.base'\nexport const manifest={id:'ext.updatable',version:'2.0.0',
        dependencies:[BASE,],loadAfter:[BASE,],dataLifecycle:true};export default {};`;
    await manager.installFromCode(code, { id: previous.id, update: true,
        integrity: await computeCodeIntegrity(code), expectedInstall: JSON.stringify(previous) });
    assert.deepEqual(getStored().map(entry => entry.id), ['ext.base', 'ext.updatable']);
    const staged = getStored()[1];
    assert.deepEqual(staged.dependencies, ['ext.base']);
    assert.deepEqual(staged.loadAfter, ['ext.base']);
    assert.equal(staged.dataLifecycle, true);
    assert.equal(manager.has(previous.id), false);
});

test('staged updates replace dependency metadata and sort the new source before its next boot', async () => {
    const code = `export const manifest={id:'ext.updatable',version:'2.0.0',
        dependencies:{'ext.new-base':'^1.0.0'},loadAfter:['ext.after'],dataLifecycle:false};export default {};`;
    const integrity = await computeCodeIntegrity(code);
    for (const disabled of [false, true]) {
        const previous = { id: 'ext.updatable', version: '1.0.0', url: '/old.js',
            dependencies: ['ext.old-base'], loadAfter: ['ext.old-base'], dataLifecycle: true };
        const { manager, getStored } = managerWithStorage([previous,
            { id: 'ext.new-base', version: '1.0.0', url: '/new.js' },
            { id: 'ext.after', version: '1.0.0', url: '/after.js' },
            { id: 'ext.old-base', version: '1.0.0', url: '/old-base.js' }
        ], disabled ? ['ext.updatable'] : []);
        manager._prepareCode = () => assert.fail('staging must not import source');
        await manager.installFromCode(code, { id: previous.id, integrity, update: true,
            expectedInstall: JSON.stringify(previous) });
        const installed = getStored();
        const staged = installed.find(entry => entry.id === previous.id);
        assert.deepEqual(staged.dependencies, { 'ext.new-base': '^1.0.0' });
        assert.deepEqual(staged.loadAfter, ['ext.after']);
        assert.equal(staged.dataLifecycle, undefined);
        const order = installed.map(entry => entry.id);
        for (const dependency of ['ext.new-base', 'ext.after']) {
            assert.ok(order.indexOf(dependency) < order.indexOf(previous.id));
        }
        const reboot = managerWithStorage(installed, disabled ? ['ext.updatable'] : []).manager;
        reboot._loadInstalledEntry = async entry => reboot.loadModule(entry.id, {}, {
            version: entry.version, dependencies: entry.dependencies, loadAfter: entry.loadAfter
        });
        await reboot.loadInstalled();
        assert.equal(reboot.getState(previous.id), disabled ? undefined : 'active');
    }
});

test('unreadable staged constraints leave the existing install intact until it can be updated while loaded', async () => {
    for (const field of ["dependencies:dependencies()", "dependencies:'null'", 'loadAfter:ORDER', 'dataLifecycle:customData']) {
        const previous = { id: 'ext.updatable', version: '1.0.0', url: '/old.js' };
        const { manager, getStored, writes } = managerWithStorage([previous]);
        const code = `export const manifest={id:'ext.updatable',version:'2.0.0',${field}};export default {};`;
        await assert.rejects(manager.installFromCode(code, { id: previous.id, update: true,
            integrity: await computeCodeIntegrity(code), expectedInstall: JSON.stringify(previous) }), /load the module before updating/);
        assert.deepEqual(getStored(), [previous]);
        assert.equal(writes.length, 0);
    }
});

test('stopped and boot-disabled updates reject accessor overrides without discarding the working source', async t => {
    t.after(() => { delete globalThis.__stagedAccessorEvaluated; });
    const oldCode = updateCode('1.0.0');
    const previous = { id: 'ext.updatable', version: '1.0.0', kind: 'code', code: oldCode,
        integrity: await computeCodeIntegrity(oldCode), updateSource: { url: '/modules/updatable.js' } };
    const imports = sourceImportHarness(t, oldCode);
    for (const disabled of [false, true]) {
        for (const override of ["get id(){globalThis.__stagedAccessorEvaluated=true;return 'ext.other'}",
            "get version(){return '9.0.0'}", 'get dependencies(){return missingDependency}',
            'get loadAfter(){return missingOrder}', 'get dataLifecycle(){return true}',
            "id(){return 'ext.other'}"]) {
            const { manager, getStored, writes } = managerWithStorage([previous], disabled ? [previous.id] : []);
            const beforeImports = imports.imports();
            const code = `export const manifest={id:'ext.updatable',version:'2.0.0',${override}};export default {};`;
            await assert.rejects(manager.installFromCode(code, { id: previous.id, update: true,
                integrity: await computeCodeIntegrity(code), expectedInstall: JSON.stringify(previous) }),
            /matching external module id|load the module before updating/);
            assert.deepEqual(getStored(), [previous]);
            assert.equal(writes.length, 0);
            assert.equal(manager.has(previous.id), false);
            assert.deepEqual(manager.getDisabledIds(), disabled ? [previous.id] : []);
            assert.equal(globalThis.__stagedAccessorEvaluated, undefined);
            assert.equal(imports.imports(), beforeImports);
            await manager.enableInstalled(previous.id);
            assert.equal(manager.getState(previous.id), 'active');
            assert.equal(manager.manifests.get(previous.id).version, '1.0.0', 'the working source can still be enabled');
        }
    }
});

test('escaped staged metadata cannot discard the working source or introduce incorrect dependency stamps', async t => {
    const oldCode = "export const manifest={id:'ext.updatable',version:'1.0.0',dependencies:['ext.original-base']};export default {};";
    const previous = { id: 'ext.updatable', version: '1.0.0', kind: 'code', code: oldCode,
        integrity: await computeCodeIntegrity(oldCode), dependencies: ['ext.original-base'] };
    const imports = sourceImportHarness(t, oldCode);
    t.after(() => { delete globalThis.__escapedMetadataRan; });
    const fixtures = [
        ['', String.raw`type:'\x63ore'`],
        ['', String.raw`'t\u0079pe':'core'`],
        [String.raw`const TYPE='\u{63}ore';`, 'type:TYPE'],
        ['', String.raw`dependencies:['ext.\x62ase']`],
        ['', String.raw`dependencies:{'ext.\u0062ase':'^1.0.0'}`],
        ['', String.raw`dependencies:{'ext.base':'\x5e1.0.0'}`],
        [String.raw`const BASE='ext.\u0062ase';`, 'loadAfter:[BASE]']
    ];
    for (const disabled of [false, true]) {
        for (const [prefix, field] of fixtures) {
            const { manager, getStored, writes } = managerWithStorage([previous], disabled ? [previous.id] : []);
            await manager.loadModule('ext.original-base', {}, { version: '1.0.0' });
            const beforeImports = imports.imports();
            const code = `${prefix}globalThis.__escapedMetadataRan=true;
                export const manifest={id:'ext.updatable',version:'2.0.0',${field}};export default {};`;
            await assert.rejects(manager.installFromCode(code, { id: previous.id, update: true,
                integrity: await computeCodeIntegrity(code), expectedInstall: JSON.stringify(previous) }),
            /matching external module id|load the module before updating/);
            assert.deepEqual(getStored(), [previous]);
            assert.equal(writes.length, 0);
            assert.equal(imports.imports(), beforeImports);
            assert.equal(globalThis.__escapedMetadataRan, undefined);
            assert.deepEqual(manager.getDisabledIds(), disabled ? [previous.id] : []);
            await manager.enableInstalled(previous.id);
            assert.equal(manager.getState(previous.id), 'active');
            assert.equal(manager.manifests.get(previous.id).version, '1.0.0');
        }
    }
});

test('manifest mutations cannot discard a stopped or boot-disabled module\'s working source', async t => {
    const oldCode = `export const manifest={id:'ext.updatable',version:'1.0.0',
        dependencies:['ext.base'],loadAfter:['ext.base'],dataLifecycle:true};export default {};`;
    const previous = { id: 'ext.updatable', version: '1.0.0', kind: 'code', code: oldCode,
        integrity: await computeCodeIntegrity(oldCode), dependencies: ['ext.base'], loadAfter: ['ext.base'],
        dataLifecycle: true, updateSource: { url: '/modules/updatable.js' } };
    const fixtures = [
        ['id', '', "manifest.id='ext.other';"],
        ['version', '', "manifest.version='9.0.0';"],
        ['type', '', "manifest.type='core';"],
        ['dependency array', '', "manifest.dependencies.push('ext.missing');"],
        ['dependency map', '', "manifest.dependencies={'ext.missing':'^1.0.0'};"],
        ['load order', '', "manifest.loadAfter[0]='ext.missing';"],
        ['data lifecycle', '', 'manifest.dataLifecycle=true;'],
        ['alias', '', "const alias=manifest;Object.assign(alias,{id:'ext.other'});"],
        ['nested alias', '', "const deps=manifest.dependencies;deps.push('ext.missing');"],
        ['earlier closure', "function mutate(){manifest.id='ext.other';}", 'mutate();'],
        ['template interpolation', '', "`${`${manifest.id='ext.other'}`}`;"],
        ['escaped identifier', '', String.raw`m\u0061nifest.id='ext.other';`],
        ['direct eval', '', `eval("mani"+"fest.id='ext.other'");`]
    ];
    for (const disabled of [false, true]) {
        for (const [name, prefix, suffix] of fixtures) {
            await t.test(`${disabled ? 'boot-disabled' : 'stopped'}: ${name}`, async t => {
                const imports = sourceImportHarness(t, oldCode);
                const { manager, getStored, writes } = managerWithStorage([previous], disabled ? [previous.id] : []);
                await manager.loadModule('ext.base', {}, { version: '1.0.0' });
                manager.get('core.storage').api.set('ext.updatable:settings', { keep: true });
                writes.length = 0;
                manager._recordScan(previous.id, [], 'load');
                const scan = manager.getScanResult(previous.id);
                const sourceScans = [];
                manager.on('module:source-scan', result => sourceScans.push(result));
                const code = `${prefix}export const manifest={id:'ext.updatable',version:'2.0.0',
                    dependencies:['ext.base'],loadAfter:['ext.base'],dataLifecycle:false};${suffix}export default {};`;
                await assert.rejects(manager.installFromCode(code, { id: previous.id, update: true,
                    integrity: await computeCodeIntegrity(code), expectedInstall: JSON.stringify(previous) }),
                /load the module before updating/);
                assert.deepEqual(getStored(), [previous]);
                assert.equal(writes.length, 0, 'validation must precede every persistence write');
                assert.equal(imports.imports(), 0, 'the candidate must remain unevaluated');
                assert.equal(manager.has(previous.id), false);
                assert.deepEqual(manager.getDisabledIds(), disabled ? [previous.id] : []);
                assert.deepEqual(manager.getScanResult(previous.id), scan);
                assert.deepEqual(sourceScans, []);
                assert.deepEqual(manager.get('core.storage').api.get('ext.updatable:settings'), { keep: true });
                await manager.enableInstalled(previous.id);
                assert.equal(manager.getState(previous.id), 'active');
                assert.equal(manager.manifests.get(previous.id).version, '1.0.0');
                assert.deepEqual(manager.manifests.get(previous.id).dependencies, ['ext.base']);
            });
        }
    }
});

test('literal staged updates preserve settings and disable flags through persistence failure and later enable', async t => {
    const code = `const BASE='ext.base';export const manifest={id:'ext.updatable',version:'2.0.0',
        dependencies:[BASE],loadAfter:[BASE],dataLifecycle:true};
        // References inside comments and strings do not mutate anything.
        export default {note:"manifest.id='ext.other'"};`;
    sourceImportHarness(t, code);
    const integrity = await computeCodeIntegrity(code);
    for (const disabled of [false, true]) {
        for (const failure of [true, false]) {
            const previous = { id: 'ext.updatable', version: '1.0.0', url: '/old.js',
                updateSource: { url: '/modules/updatable.js' } };
            const { manager, getStored, failWrites } = managerWithStorage([previous], disabled ? [previous.id] : []);
            await manager.loadModule('ext.base', {}, { version: '1.0.0' });
            manager.get('core.storage').api.set('ext.updatable:settings', { keep: true });
            if (failure) failWrites.add('installedModules');
            const operation = manager.installFromCode(code, { id: previous.id, integrity, update: true,
                expectedInstall: JSON.stringify(previous) });
            if (failure) {
                await assert.rejects(operation, /Could not persist/);
                assert.deepEqual(getStored(), [previous]);
                assert.equal(manager.installedSourceScanResults.has(previous.id), false);
            } else {
                await operation;
                const saved = getStored()[0];
                assert.equal(saved.code, code);
                assert.equal(saved.integrity, integrity);
                assert.equal(saved.version, '2.0.0');
                assert.deepEqual(saved.updateSource, previous.updateSource);
                assert.deepEqual(saved.dependencies, ['ext.base']);
                assert.deepEqual(saved.loadAfter, ['ext.base']);
                assert.equal(saved.dataLifecycle, true);
            }
            assert.equal(manager.has(previous.id), false);
            assert.deepEqual(manager.getDisabledIds(), disabled ? [previous.id] : []);
            assert.deepEqual(manager.get('core.storage').api.get('ext.updatable:settings'), { keep: true });
            if (!failure) {
                await manager.enableInstalled(previous.id);
                assert.equal(manager.getState(previous.id), 'active');
                assert.equal(manager.manifests.get(previous.id).version, '2.0.0');
                assert.deepEqual(manager.getDisabledIds(), []);
                assert.equal(manager.getScanResult(previous.id).origin, 'enable');
            }
        }
    }
});

test('loaded updates validate mutated metadata and retain paused state and rollback', async t => {
    const code = `export const manifest={id:'ext.updatable',version:'2.0.0',dependencies:[]};
        manifest.dependencies.push('ext.base');export default {generation:2,
            onLoad(){if(globalThis.__failManifestUpdate)throw new Error('rejected replacement');}};`;
    sourceImportHarness(t, code);
    t.after(() => { delete globalThis.__failManifestUpdate; });
    const integrity = await computeCodeIntegrity(code);
    for (const paused of [false, true]) {
        for (const failure of [false, true]) {
            const previous = { id: 'ext.updatable', version: '1.0.0', url: '/old.js' };
            const { manager, getStored } = managerWithStorage([previous], paused ? [previous.id] : []);
            const original = { generation: 1 };
            await manager.loadModule('ext.base', {}, { version: '1.0.0' });
            await manager.loadModule(previous.id, original, { version: '1.0.0' });
            await manager.loadModule('ext.after', {});
            if (paused) await manager.setEnabled(previous.id, false);
            globalThis.__failManifestUpdate = failure;
            const operation = manager.installFromCode(code, { id: previous.id, integrity, update: true,
                expectedInstall: JSON.stringify(previous) });
            if (failure) {
                await assert.rejects(operation, /rejected replacement/);
                assert.deepEqual(getStored(), [previous]);
                assert.equal(manager.get(previous.id), original);
            } else {
                await operation;
                assert.equal(manager.get(previous.id).generation, 2);
                assert.equal(getStored()[0].code, code);
                assert.deepEqual(getStored()[0].dependencies, ['ext.base'], 'runtime metadata supplies the stamps');
            }
            assert.equal(manager.getState(previous.id), paused ? 'disabled' : 'active');
            assert.deepEqual(manager.getDisabledIds(), paused ? [previous.id] : []);
            assert.deepEqual(manager.loadOrder, ['ext.base', previous.id, 'ext.after']);
        }
    }
});

function sourceImportHarness(t, code) {
    const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
    let imports = 0;
    // Node cannot import blob URLs. Preserve the production prepare/import
    // path, using fresh data URLs for this fixture's real module evaluation.
    URL.createObjectURL = () => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${++imports}`;
    URL.revokeObjectURL = () => {};
    t.after(() => { URL.createObjectURL = create; URL.revokeObjectURL = revoke; });
    return { imports: () => imports };
}

test('candidate scans become live only after an update succeeds', async t => {
    const code = `export const manifest={id:'ext.updatable',version:'2.0.0'};
        export default {onLoad(){if(globalThis.__rejectScanUpdate)throw new Error('broken update');},
        onUpdate(){eval('1+1');}};`;
    const integrity = await computeCodeIntegrity(code);
    sourceImportHarness(t, code);
    t.after(() => { delete globalThis.__rejectScanUpdate; });
    for (const outcome of ['persist-failure', 'reload-failure', 'success']) {
        const previous = { id: 'ext.updatable', version: '1.0.0', url: '/old.js' };
        const { manager, getStored, failWrites } = managerWithStorage([previous]);
        await manager.loadModule(previous.id, {}, { version: '1.0.0' });
        manager._recordScan(previous.id, [], 'load');
        const oldScan = manager.getScanResult(previous.id);
        const events = [];
        manager.on('module:scan', scan => events.push(scan));
        if (outcome === 'persist-failure') failWrites.add('installedModules');
        globalThis.__rejectScanUpdate = outcome === 'reload-failure';
        const operation = manager.installFromCode(code, { id: previous.id, integrity, update: true,
            expectedInstall: JSON.stringify(previous) });
        if (outcome === 'success') {
            await operation;
            assert.equal(manager.getScanResult(previous.id).origin, 'update');
            assert.ok(manager.getScanResult(previous.id).findings.some(item => item.severity === 'high'));
            assert.equal(events.length, 1);
        } else {
            await assert.rejects(operation, outcome === 'persist-failure' ? /Could not persist/ : /broken update/);
            assert.deepEqual(manager.getScanResult(previous.id), oldScan);
            assert.deepEqual(getStored(), [previous]);
            assert.equal(events.length, 0, 'rejected source must not change live scan badges or console results');
        }
    }
});

test('an install changed during the awaited update digest is rejected before any source is imported', async t => {
    const code = `globalThis.__staleUpdateExecuted = true;
        export const manifest={id:'ext.updatable',version:'2.0.0'};export default {};`;
    const integrity = await computeCodeIntegrity(code);
    const imports = sourceImportHarness(t, code);
    const subtle = globalThis.crypto.subtle, digest = subtle.digest;
    t.after(() => { subtle.digest = digest; delete globalThis.__staleUpdateExecuted; });
    for (const change of ['uninstall', 'replace-record', 'replace-runtime', 'safe-mode']) {
        let releaseDigest, digestStarted;
        const started = new Promise(resolve => { digestStarted = resolve; });
        const resume = new Promise(resolve => { releaseDigest = resolve; });
        subtle.digest = async (...args) => {
            const result = await digest.apply(subtle, args);
            digestStarted();
            await resume;
            return result;
        };
        const previous = { id: 'ext.updatable', version: '1.0.0', url: '/old.js' };
        const { manager } = managerWithStorage([previous]);
        await manager.loadModule(previous.id, {}, { version: '1.0.0' });
        manager._recordScan(previous.id, [], 'load');
        const operation = manager.installFromCode(code, { id: previous.id, integrity, update: true,
            expectedInstall: JSON.stringify(previous) });
        await started;
        if (change === 'uninstall') await manager.uninstall(previous.id);
        if (change === 'replace-record') manager.get('core.storage').api.set('installedModules', [{ ...previous, url: '/replacement.js' }]);
        if (change === 'replace-runtime') await manager.reloadModule(previous.id, {}, { version: '1.0.0' });
        if (change === 'safe-mode') await manager.enterSafeMode();
        releaseDigest();
        await assert.rejects(operation, /changed since|no longer available/);
        assert.equal(imports.imports(), 0);
        assert.equal(globalThis.__staleUpdateExecuted, undefined);
    }
});

test('failed updates restore both the installed source and the previous paused runtime', async () => {
    const previous = { id: 'ext.updatable', version: '1.0.0', url: '/old.js' };
    const { manager, getStored } = managerWithStorage([previous], ['ext.updatable']);
    const original = { generation: 1 };
    await manager.loadModule('ext.updatable', original, { version: '1.0.0' });
    await manager.setEnabled('ext.updatable', false);
    const code = updateCode('2.0.0');
    const integrity = await computeCodeIntegrity(code);
    manager._prepareCode = async () => ({ id: 'ext.updatable', integrity,
        manifest: { id: 'ext.updatable', version: '2.0.0' },
        def: { onLoad() { throw new Error('broken update'); } } });
    await assert.rejects(manager.installFromCode(code, { id: 'ext.updatable', integrity, update: true,
        expectedInstall: JSON.stringify(previous) }), /broken update/);
    assert.equal(manager.get('ext.updatable'), original);
    assert.equal(manager.getState('ext.updatable'), 'disabled');
    assert.deepEqual(manager.getDisabledIds(), ['ext.updatable']);
    assert.deepEqual(getStored(), [previous]);
});

test('stale, same-version and downgraded updates cannot replace an installed module', async () => {
    const previous = { id: 'ext.updatable', version: '2.0.0', url: '/old.js' };
    const { manager, getStored, writes } = managerWithStorage([previous]);
    manager._prepareCode = () => assert.fail('invalid updates must be rejected before import');
    for (const version of ['1.0.0', '2.0.0', '2.0.0+build']) {
        await assert.rejects(manager.installFromCode(updateCode(version), { id: 'ext.updatable', update: true,
            expectedInstall: JSON.stringify(previous) }), /not a newer/);
    }
    await assert.rejects(manager.installFromCode(updateCode('3.0.0'), { id: 'ext.updatable', update: true,
        expectedInstall: JSON.stringify({ ...previous, url: '/different.js' }) }), /changed since/);
    assert.deepEqual(getStored(), [previous]);
    assert.equal(writes.length, 0);
});

test('update persistence failure keeps the current runtime and install record intact', async () => {
    const previous = { id: 'ext.updatable', version: '1.0.0', url: '/old.js' };
    const { manager, getStored, failWrites } = managerWithStorage([previous]);
    const original = {};
    await manager.loadModule('ext.updatable', original, { version: '1.0.0' });
    const code = updateCode('2.0.0');
    const integrity = await computeCodeIntegrity(code);
    manager._prepareCode = async () => ({ id: 'ext.updatable', def: {}, integrity,
        manifest: { id: 'ext.updatable', version: '2.0.0' } });
    failWrites.add('installedModules');
    await assert.rejects(manager.installFromCode(code, { id: 'ext.updatable', integrity, update: true,
        expectedInstall: JSON.stringify(previous) }), /Could not persist/);
    assert.equal(manager.get('ext.updatable'), original);
    assert.deepEqual(getStored(), [previous]);
});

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

test('reload lifecycle events identify transient unloads', async () => {
    const manager = new ModuleManager({ profileManager: null });
    const events = [];
    manager.on('module:before-unload', (payload) => events.push(['before', payload]));
    manager.on('module:unloaded', (payload) => events.push(['after', payload]));
    await manager.loadModule('ext.reload-events', {});

    await manager.reloadModule('ext.reload-events');

    assert.deepEqual(events, [
        ['before', { id: 'ext.reload-events', reloading: true }],
        ['after', { id: 'ext.reload-events', reloading: true }]
    ]);
});

test('reloading camera and presence modules preserves same-frame avatar updates', async () => {
    const manager = new ModuleManager({ profileManager: null });
    let playerPosition = 0;
    let avatarPosition = 0;
    const order = ['core.input', 'core.scene', 'core.entities', 'core.presence'];
    await manager.loadModule('core.input', {});
    await manager.loadModule('core.scene', { onUpdate() { playerPosition++; } });
    await manager.loadModule('core.entities', {});
    await manager.loadModule('core.presence', { onUpdate() { avatarPosition = playerPosition; } });
    const loadedOrders = [];
    manager.on('module:loaded', () => loadedOrders.push([...manager.loadOrder]));
    for (const id of ['core.scene', 'core.presence', 'core.entities', 'core.scene']) {
        await manager.reloadModule(id);
        manager.update(1 / 60);
        assert.equal(avatarPosition, playerPosition, 'the avatar follows this frame, not the previous frame');
        assert.deepEqual(manager.loadOrder, order);
    }
    assert.ok(loadedOrders.every(value => JSON.stringify(value) === JSON.stringify(order)),
        'dependency callbacks also observe the preserved order');
});

test('failed reload restores the original update slot along with the old module', async () => {
    const manager = new ModuleManager({ profileManager: null });
    const calls = [];
    for (const id of ['first', 'middle', 'last']) {
        await manager.loadModule(id, { onUpdate() { calls.push(id); } });
    }
    await assert.rejects(manager.reloadModule('middle', {
        onLoad() { throw new Error('reload probe failed'); }
    }), /reload probe failed/);
    manager.update(1 / 60);
    assert.deepEqual(calls, ['first', 'middle', 'last']);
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
            options: {
                id: 'ext.pinned', integrity, externalOnly: true,
                scanOrigin: 'boot'
            }
        },
        {
            kind: 'url', url: '/modules/legacy.js',
            options: { id: 'ext.legacy', scanOrigin: 'boot' }
        }
    ]);
});

test('setEnabled with persist writes disabledModules before the runtime flip', async () => {
    const { manager, getStored, writes } = managerWithStorage();
    let flaggedAtDisable;
    await manager.loadModule('ext.togglable', {
        onDisable: () => { flaggedAtDisable = [...getStored('disabledModules')]; }
    });

    await manager.setEnabled('ext.togglable', false, { persist: true });
    assert.equal(manager.getState('ext.togglable'), 'disabled');
    assert.deepEqual(getStored('disabledModules'), ['ext.togglable']);
    assert.deepEqual(flaggedAtDisable, ['ext.togglable'],
        'the flag is persisted before the module is paused');

    await manager.setEnabled('ext.togglable', true, { persist: true });
    assert.equal(manager.getState('ext.togglable'), 'active');
    assert.deepEqual(getStored('disabledModules'), []);

    // The plain runtime toggle (the auto-disable path) never touches storage.
    const persistedWrites = disabledWrites(writes).length;
    await manager.setEnabled('ext.togglable', false);
    await manager.setEnabled('ext.togglable', true);
    assert.equal(manager.getState('ext.togglable'), 'active');
    assert.equal(disabledWrites(writes).length, persistedWrites);
});

test('setEnabled persist failure leaves the module running', async () => {
    const { manager, getStored, failWrites } = managerWithStorage();
    await manager.loadModule('ext.solid', {});
    failWrites.add('disabledModules');

    await assert.rejects(
        manager.setEnabled('ext.solid', false, { persist: true }),
        /disable list/
    );
    assert.equal(manager.getState('ext.solid'), 'active');
    assert.deepEqual(getStored('disabledModules'), []);
});

test('essential modules refuse persistent disable but allow a runtime pause', async () => {
    const { manager, getStored, writes } = managerWithStorage();
    await manager.loadModule('core.input', {});

    for (const id of ESSENTIAL_MODULES) {
        await assert.rejects(
            manager.setEnabled(id, false, { persist: true }),
            /essential/
        );
    }
    assert.equal(disabledWrites(writes).length, 0);
    assert.deepEqual(getStored('disabledModules'), []);
    assert.equal(manager.getState('core.input'), 'active');

    await manager.setEnabled('core.input', false);
    assert.equal(manager.getState('core.input'), 'disabled');
    assert.equal(disabledWrites(writes).length, 0);
});

test('setEnabled with persist flags installed modules that are not loaded', async () => {
    const { manager, getStored } = managerWithStorage([
        { id: 'ext.offline', url: '/modules/offline.js' }
    ]);
    const events = [];
    manager.on('module:disabled', (event) => events.push(['disabled', event]));
    manager.on('module:enabled', (event) => events.push(['enabled', event]));

    await manager.setEnabled('ext.offline', false, { persist: true });
    assert.deepEqual(getStored('disabledModules'), ['ext.offline']);
    assert.deepEqual(events, [['disabled', { id: 'ext.offline', persisted: true }]]);

    await manager.setEnabled('ext.offline', true, { persist: true });
    assert.deepEqual(getStored('disabledModules'), []);
    assert.deepEqual(events[1], ['enabled', { id: 'ext.offline', persisted: true }]);

    await assert.rejects(
        manager.setEnabled('ext.unknown', false, { persist: true }),
        /not loaded or installed/
    );
    await assert.rejects(
        manager.setEnabled('ext.offline', false),
        /not loaded/
    );
});

test('loadInstalled skips disabled modules and their dependents without evaluating them', async () => {
    const { manager } = managerWithStorage([
        { id: 'ext.base', url: '/modules/base.js' },
        { id: 'ext.mid', url: '/modules/mid.js', dependencies: ['ext.base'] },
        { id: 'ext.leaf', url: '/modules/leaf.js', dependencies: { 'ext.mid': '^1.0.0' } },
        { id: 'ext.free', url: '/modules/free.js' }
    ], ['ext.base']);
    const loads = [];
    manager.loadFromURL = async (url, options) => {
        loads.push(options.id);
        return {};
    };
    const errors = [];
    manager.on('module:error', (event) => errors.push(event));

    const originalWarn = console.warn;
    console.warn = () => {};
    try {
        await manager.loadInstalled();
    } finally {
        console.warn = originalWarn;
    }

    assert.deepEqual(loads, ['ext.free'],
        'only the unconstrained module is evaluated');
    assert.deepEqual(errors.map((event) => [event.id, event.phase]), [
        ['ext.mid', 'dependency-disabled'],
        ['ext.leaf', 'dependency-disabled']
    ]);
    assert.match(errors[0].error.message, /'ext\.base'/);
    assert.match(errors[1].error.message, /'ext\.mid'/,
        'a transitively skipped module names the module that blocked it');
});

test('loadInstalled re-stamps drifted ordering metadata in one batched write', async () => {
    const { manager, getStored, writes } = managerWithStorage([
        { id: 'ext.base', url: '/modules/base.js' },
        { id: 'ext.mid', url: '/modules/mid.js' }
    ]);
    const manifests = {
        'ext.base': {},
        'ext.mid': { dependencies: ['ext.base'], loadAfter: ['ext.base'] }
    };
    manager.loadFromURL = (url, options) =>
        manager.loadModule(options.id, {}, manifests[options.id]);

    await manager.loadInstalled();

    assert.equal(installedWrites(writes).length, 1,
        'both re-stamps land in a single storage write');
    assert.deepEqual(getStored(), [
        { id: 'ext.base', url: '/modules/base.js' },
        {
            id: 'ext.mid', url: '/modules/mid.js',
            dependencies: ['ext.base'], loadAfter: ['ext.base']
        }
    ]);

    // Records that already match the live manifest produce no write at all.
    const second = managerWithStorage([
        { id: 'ext.solo', url: '/modules/solo.js', loadAfter: ['ext.base'] }
    ]);
    second.manager.loadFromURL = (url, options) =>
        second.manager.loadModule(options.id, {}, { loadAfter: ['ext.base'] });
    await second.manager.loadInstalled();
    assert.equal(installedWrites(second.writes).length, 0);
});

test('applyPersistedDisabled pauses loaded modules and ignores unknown ids', async () => {
    const { manager, getStored } = managerWithStorage([], ['ext.loaded', 'ext.ghost']);
    const calls = [];
    await manager.loadModule('ext.loaded', { onDisable: () => calls.push('disable') });

    await manager.applyPersistedDisabled();

    assert.equal(manager.getState('ext.loaded'), 'disabled');
    assert.deepEqual(calls, ['disable']);
    assert.deepEqual(getStored('disabledModules'), ['ext.loaded', 'ext.ghost'],
        'applying the flags never rewrites them');
});

test('enableInstalled re-enables a loaded module and clears its flag', async () => {
    const { manager, getStored } = managerWithStorage();
    await manager.loadModule('ext.paused', {});
    await manager.setEnabled('ext.paused', false, { persist: true });
    assert.deepEqual(getStored('disabledModules'), ['ext.paused']);

    await manager.enableInstalled('ext.paused');

    assert.equal(manager.getState('ext.paused'), 'active');
    assert.deepEqual(getStored('disabledModules'), []);

    await assert.rejects(manager.enableInstalled('ext.nope'), /not loaded or installed/);
});

test('enableInstalled loads a flagged install after verifying its pin', async () => {
    const code = 'export default {};';
    const integrity = await computeCodeIntegrity(code);
    const { manager, getStored } = managerWithStorage([
        { id: 'ext.pinned', kind: 'code', code, integrity }
    ], ['ext.pinned']);
    const calls = [];
    manager.loadOrReloadFromCode = async (source, options) => {
        calls.push(options);
        return {};
    };

    await manager.enableInstalled('ext.pinned');

    assert.deepEqual(getStored('disabledModules'), []);
    assert.deepEqual(calls, [{
        id: 'ext.pinned', integrity, externalOnly: true, scanOrigin: 'enable'
    }]);

    const tampered = managerWithStorage([
        { id: 'ext.bad', kind: 'code', code, integrity: `sha256-${'0'.repeat(64)}` }
    ], ['ext.bad']);
    tampered.manager.loadOrReloadFromCode = async () => {
        throw new Error('must not import tampered source');
    };
    await assert.rejects(
        tampered.manager.enableInstalled('ext.bad'),
        /integrity mismatch/
    );
});

test('enterSafeMode persists first, isolates unload failures, and re-enables core modules', async () => {
    const { manager, getStored, writes } = managerWithStorage([
        { id: 'ext.one', url: '/modules/one.js' },
        { id: 'ext.throwy', url: '/modules/throwy.js' },
        { id: 'ext.stuck', url: '/modules/stuck.js' }
    ]);
    await manager.loadModule('core.demo', {});
    await manager.setEnabled('core.demo', false);
    await manager.loadModule('ext.one', {});
    await manager.loadModule('ext.throwy', {
        onUnload: () => { throw new Error('unload failure'); }
    });
    let releaseStuck;
    await manager.loadModule('ext.stuck', {
        onUnload: () => new Promise((resolve) => { releaseStuck = resolve; })
    });
    // An unload already in flight makes safe mode's own unload attempt
    // throw, exercising the failures path without aborting the sweep.
    const pendingUnload = manager.unloadModule('ext.stuck', { force: true });

    const originalError = console.error;
    console.error = () => {};
    let result;
    try {
        result = await manager.enterSafeMode();
    } finally {
        console.error = originalError;
    }

    assert.deepEqual(result.disabledPersisted, ['ext.one', 'ext.throwy', 'ext.stuck']);
    assert.deepEqual(getStored('disabledModules'), ['ext.one', 'ext.throwy', 'ext.stuck'],
        'the clean state is persisted despite the failed unload');
    assert.equal(disabledWrites(writes).length, 1);
    // A throwing onUnload is contained inside unloadModule (teardown
    // continues), so the module still counts as unloaded; only an unload
    // the manager refuses outright lands in failures.
    assert.deepEqual(result.unloaded, ['ext.throwy', 'ext.one'],
        'non-core modules unload in reverse load order');
    assert.deepEqual(result.failures.map((failure) => failure.id), ['ext.stuck']);
    assert.match(result.failures[0].error.message, /already unloading/);
    assert.deepEqual(result.reenabled, ['core.demo']);
    assert.equal(manager.getState('core.demo'), 'active');
    assert.equal(manager.has('ext.one'), false);
    assert.equal(manager.has('ext.throwy'), false);

    releaseStuck();
    await pendingUnload;
    assert.equal(manager.has('ext.stuck'), false);
});

test('enterSafeMode aborts before unloading when the persist write fails', async () => {
    const { manager, failWrites } = managerWithStorage([
        { id: 'ext.solo', url: '/modules/solo.js' }
    ]);
    await manager.loadModule('ext.solo', {});
    failWrites.add('disabledModules');

    await assert.rejects(manager.enterSafeMode(), /persist safe mode/i);
    assert.equal(manager.getState('ext.solo'), 'active');
    assert.equal(manager.has('ext.solo'), true);

    // The in-flight guard is released after a failure, so a retry works.
    failWrites.delete('disabledModules');
    const result = await manager.enterSafeMode();
    assert.deepEqual(result.unloaded, ['ext.solo']);
    assert.equal(manager.has('ext.solo'), false);
});

test('concurrent enterSafeMode calls share one run', async () => {
    const { manager, writes } = managerWithStorage([
        { id: 'ext.slow', url: '/modules/slow.js' }
    ]);
    await manager.loadModule('ext.slow', {
        onUnload: async () => { await Promise.resolve(); }
    });

    const first = manager.enterSafeMode();
    const second = manager.enterSafeMode();
    const [resultA, resultB] = await Promise.all([first, second]);

    // The second caller must NOT receive the in-flight promise (a module's
    // onUnload awaiting it would deadlock the run driving that very hook);
    // it gets an immediate "already running" summary instead.
    assert.equal(resultB.alreadyRunning, true, 'the second caller is told a run is in progress');
    assert.deepEqual(resultB.unloaded, []);
    assert.equal(disabledWrites(writes).length, 1, 'safe mode only ran once');
    assert.deepEqual(resultA.unloaded, ['ext.slow']);
    assert.equal(resultA.alreadyRunning, undefined);
});

test('installFromCode stamps ordering metadata and auto-sorts the installed list', async () => {
    const code = 'export default {};';
    const integrity = await computeCodeIntegrity(code);
    const { manager, getStored } = managerWithStorage([
        {
            id: 'ext.plugin', kind: 'code', code: 'old code',
            integrity: `sha256-${'3'.repeat(64)}`
        },
        { id: 'ext.base', url: '/modules/base.js' }
    ]);
    await manager.loadModule('ext.base', {});
    manager._prepareCode = async () => ({
        id: 'ext.plugin',
        def: {},
        integrity,
        manifest: {
            id: 'ext.plugin', type: 'user', source: 'inline',
            dependencies: { 'ext.base': '*' },
            loadAfter: ['ext.zeta']
        }
    });

    await manager.installFromCode(code, { id: 'ext.plugin' });

    // The record was replaced in place (one record per id), stamped with
    // the manifest's ordering metadata, and the sort moved it after the
    // installed module it depends on.
    assert.deepEqual(getStored(), [
        { id: 'ext.base', url: '/modules/base.js' },
        {
            id: 'ext.plugin',
            kind: 'code',
            code,
            integrity,
            dependencies: { 'ext.base': '*' },
            loadAfter: ['ext.zeta']
        }
    ]);
    assert.equal(manager.getState('ext.plugin'), 'active');
});

test('autoSortInstalled performs a stable topological sort and persists it', () => {
    const { manager, getStored, writes } = managerWithStorage([
        { id: 'ext.c', url: '/c.js', dependencies: { 'ext.a': '^1.0.0' } },
        { id: 'ext.a', url: '/a.js' },
        { id: 'ext.d', url: '/d.js', loadAfter: ['ext.b'] },
        { id: 'ext.b', url: '/b.js' },
        { id: 'ext.free', url: '/free.js' }
    ]);
    const events = [];
    manager.on('modules:order-changed', (event) => events.push(event));

    const result = manager.autoSortInstalled();

    const expected = ['ext.a', 'ext.c', 'ext.b', 'ext.d', 'ext.free'];
    assert.deepEqual(result.order, expected);
    assert.equal(result.changed, true);
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(getStored().map((entry) => entry.id), expected);
    assert.deepEqual(events, [{ order: expected }]);

    const repeat = manager.autoSortInstalled();
    assert.equal(repeat.changed, false);
    assert.equal(events.length, 1, 'an unchanged sort emits no event');
    assert.equal(installedWrites(writes).length, 1, 'an unchanged sort writes nothing');
});

test('autoSortInstalled dryRun computes the order without persisting', () => {
    const { manager, getStored, writes } = managerWithStorage([
        { id: 'ext.late', url: '/late.js', dependencies: ['ext.early'] },
        { id: 'ext.early', url: '/early.js' }
    ]);
    const events = [];
    manager.on('modules:order-changed', (event) => events.push(event));

    const result = manager.autoSortInstalled({ dryRun: true });

    assert.deepEqual(result.order, ['ext.early', 'ext.late']);
    assert.equal(result.changed, true);
    assert.deepEqual(getStored().map((entry) => entry.id), ['ext.late', 'ext.early']);
    assert.equal(writes.length, 0);
    assert.equal(events.length, 0);
});

test('autoSortInstalled keeps the current order for cycles and duplicate ids', () => {
    const cyclic = managerWithStorage([
        { id: 'ext.x', url: '/x.js', dependencies: ['ext.y'] },
        { id: 'ext.y', url: '/y.js', loadAfter: ['ext.x'] }
    ]);
    const cycleResult = cyclic.manager.autoSortInstalled();
    assert.equal(cycleResult.changed, false);
    assert.deepEqual(cycleResult.order, ['ext.x', 'ext.y']);
    assert.equal(cycleResult.warnings.length, 1);
    assert.equal(cycleResult.warnings[0].kind, 'cycle');
    assert.deepEqual(cycleResult.warnings[0].ids, ['ext.x', 'ext.y']);
    assert.equal(cyclic.writes.length, 0);

    const duped = managerWithStorage([
        { id: 'ext.dup', url: '/first.js' },
        { id: 'ext.dup', url: '/second.js' }
    ]);
    const dupResult = duped.manager.autoSortInstalled();
    assert.equal(dupResult.changed, false);
    assert.equal(dupResult.warnings.length, 1);
    assert.equal(dupResult.warnings[0].kind, 'duplicate-ids');
    assert.equal(duped.writes.length, 0);
    assert.deepEqual(duped.getStored().map((entry) => entry.url),
        ['/first.js', '/second.js']);
});

test('setInstalledOrder validates the permutation and persists it', () => {
    const { manager, getStored, writes } = managerWithStorage([
        { id: 'ext.a', url: '/a.js' },
        { id: 'ext.b', url: '/b.js' },
        { id: 'ext.c', url: '/c.js' }
    ]);
    const events = [];
    manager.on('modules:order-changed', (event) => events.push(event));

    assert.throws(() => manager.setInstalledOrder('nope'), TypeError);
    assert.throws(() => manager.setInstalledOrder(['ext.a', 'ext.b']), /exactly once/);
    assert.throws(
        () => manager.setInstalledOrder(['ext.a', 'ext.b', 'ext.c', 'ext.z']),
        /exactly once/
    );
    assert.throws(
        () => manager.setInstalledOrder(['ext.a', 'ext.a', 'ext.b']),
        /exactly once/
    );
    assert.equal(writes.length, 0, 'rejected orders write nothing');

    const result = manager.setInstalledOrder(['ext.c', 'ext.a', 'ext.b']);
    assert.deepEqual(result, { order: ['ext.c', 'ext.a', 'ext.b'], changed: true });
    assert.deepEqual(getStored().map((entry) => entry.id), ['ext.c', 'ext.a', 'ext.b']);
    assert.deepEqual(events, [{ order: ['ext.c', 'ext.a', 'ext.b'] }]);

    const unchanged = manager.setInstalledOrder(['ext.c', 'ext.a', 'ext.b']);
    assert.deepEqual(unchanged, { order: ['ext.c', 'ext.a', 'ext.b'], changed: false });
    assert.equal(writes.length, 1, 'an unchanged order writes nothing');
    assert.equal(events.length, 1);
});

test('checkInstalledOrder reports ordering, disabled and missing dependency issues', () => {
    const { manager } = managerWithStorage([
        { id: 'ext.off', url: '/off.js' },
        { id: 'ext.needs-off', url: '/needs-off.js', dependencies: ['ext.off'] },
        { id: 'ext.early', url: '/early.js', dependencies: { 'ext.late': '^1.0.0' } },
        { id: 'ext.late', url: '/late.js' },
        { id: 'ext.eager', url: '/eager.js', loadAfter: ['ext.tail'] },
        { id: 'ext.tail', url: '/tail.js' },
        { id: 'ext.wants-ghost', url: '/ghost.js', dependencies: ['ext.ghost'] },
        { id: 'ext.uses-core', url: '/uses-core.js', dependencies: ['core.scene'] },
        { id: 'ext.uses-live', url: '/uses-live.js', dependencies: ['ext.livedep'] }
    ], ['ext.off']);
    manager.modules.set('ext.livedep', {});

    const violations = manager.checkInstalledOrder();

    assert.deepEqual(
        violations.map(({ id, kind, target }) => ({ id, kind, target })),
        [
            { id: 'ext.needs-off', kind: 'disabled-dependency', target: 'ext.off' },
            { id: 'ext.early', kind: 'dependency', target: 'ext.late' },
            { id: 'ext.eager', kind: 'loadAfter', target: 'ext.tail' },
            { id: 'ext.wants-ghost', kind: 'missing-dependency', target: 'ext.ghost' }
        ],
        'core.* and loaded dependencies produce no violations'
    );
});

test('uninstall removes the record and prunes the persisted disable flag', async () => {
    const { manager, getStored } = managerWithStorage([
        { id: 'ext.gone', url: '/gone.js' },
        { id: 'ext.keep', url: '/keep.js' }
    ], ['ext.gone', 'ext.other']);

    await manager.uninstall('ext.gone');

    assert.deepEqual(getStored().map((entry) => entry.id), ['ext.keep']);
    assert.deepEqual(getStored('disabledModules'), ['ext.other']);
});

test('module-owned data survives uninstall and clears only through the explicit reset', async () => {
    const installed = [{
        id: 'ext.durable',
        url: '/modules/durable.js',
        dataLifecycle: true
    }];
    const { manager, getStored } = managerWithStorage(installed);
    let customClears = 0;
    await manager.loadModule('ext.durable', {
        onLoad(grid) {
            grid.storage.set('threads', [{ id: 'thread-1' }]);
            grid.storage.set('settings', { compact: true });
        },
        async onClearData(grid) {
            customClears += 1;
            assert.deepEqual(grid.storage.get('threads'), [{ id: 'thread-1' }]);
            return { serverCleared: true };
        }
    }, { id: 'ext.durable', type: 'user', dataLifecycle: true });

    assert.equal(manager.hasRelatedData('ext.durable'), true);
    const result = await manager.clearRelatedData('ext.durable');
    assert.equal(customClears, 1);
    assert.equal(result.localDataCleared, true);
    assert.deepEqual(result.custom, { serverCleared: true });
    assert.equal(getStored('moduleData:v1:ext.durable'), undefined);

    manager.contexts.get('ext.durable').storage.set('threads', [{ id: 'thread-2' }]);
    await manager.uninstall('ext.durable');
    assert.deepEqual(getStored(), []);
    assert.deepEqual(getStored('moduleData:v1:ext.durable'), {
        threads: [{ id: 'thread-2' }]
    }, 'uninstall does not erase independently owned module data');
});

test('durable namespace survives module reload and is removed by explicit related-data reset', async () => {
    const { manager } = managerWithStorage([{ id: 'ext.checkpoint', url: '/checkpoint.js', dataLifecycle: true }]);
    const documents = {};
    Object.assign(manager.get('core.storage').api, {
        readUserSettings: async () => ({ settings: structuredClone(documents), failed: false }),
        setModuleData: async (id, key, value) => {
            const name = `moduleData:v1:${id}`;
            documents[name] = { ...documents[name], [key]: structuredClone(value) };
            return true;
        },
        setUserSetting: async (key, value) => { documents[key] = value; return true; }
    });
    await manager.loadModule('ext.checkpoint', { onLoad() {}, onClearData() {} }, { dataLifecycle: true });
    await manager.contexts.get('ext.checkpoint').storage.setDurable('progress', { layer: 3 });
    await manager.reloadModule('ext.checkpoint');
    assert.deepEqual(await manager.contexts.get('ext.checkpoint').storage.getDurable('progress'), { layer: 3 });
    await manager.clearRelatedData('ext.checkpoint');
    assert.equal(await manager.contexts.get('ext.checkpoint').storage.getDurable('progress'), null);
});

test('custom data reset requires a disabled external module to be loaded', async () => {
    const { manager } = managerWithStorage([{
        id: 'ext.dormant',
        url: '/modules/dormant.js',
        dataLifecycle: true
    }], ['ext.dormant']);

    await assert.rejects(
        manager.clearRelatedData('ext.dormant'),
        /Load 'ext\.dormant' before clearing its custom data/
    );
});

test('auto-disable after repeated update errors never persists', async () => {
    const { manager, getStored, writes } = managerWithStorage();
    const errors = [];
    manager.on('module:error', (event) => errors.push(event));
    await manager.loadModule('ext.flaky', {
        onUpdate: () => { throw new Error('frame failure'); }
    });

    const originalError = console.error;
    console.error = () => {};
    try {
        for (let frame = 0; frame < 4; frame += 1) manager.update(0.016);
        assert.equal(manager.getState('ext.flaky'), 'active',
            'four consecutive errors are tolerated');
        manager.update(0.016);
        await manager._drain; // the disable is deferred to the frame boundary
    } finally {
        console.error = originalError;
    }

    assert.equal(manager.getState('ext.flaky'), 'disabled');
    assert.deepEqual(errors.map((event) => [event.id, event.phase]),
        [['ext.flaky', 'update']]);
    assert.equal(disabledWrites(writes).length, 0,
        'auto-disable stays runtime-only');
    assert.deepEqual(getStored('disabledModules'), []);
});

// --- Regressions from the adversarial review ---

test('isSafeBoot parses the session-only boot switch', async () => {
    const { isSafeBoot } = await import('../src/core/ModuleManager.js');
    assert.equal(isSafeBoot('?safeMode=1'), true);
    assert.equal(isSafeBoot('?safeMode'), true, 'bare presence enables it');
    assert.equal(isSafeBoot('?profile=x&safeMode=1'), true);
    assert.equal(isSafeBoot('?safeMode=0'), false);
    assert.equal(isSafeBoot('?profile=x'), false);
    assert.equal(isSafeBoot(''), false);
    assert.equal(isSafeBoot(undefined), false);
});

test('URL modules cannot claim a core id or core type', async () => {
    const { manager } = managerWithStorage();
    assert.throws(() => manager._assertExternalManifest('core.evil', {}),
        /masquerade as core/);
    assert.throws(() => manager._assertExternalManifest('ext.sneaky', { type: 'core' }),
        /masquerade as core/);
    manager._assertExternalManifest('ext.honest', { type: 'user' }); // no throw
});

test('safe mode sweeps by id namespace, not the module-authored manifest type', async () => {
    const { manager } = managerWithStorage();
    // A hostile external claiming type 'core' must not dodge the unload.
    await manager.loadModule('ext.spoof', {}, { type: 'core' });
    const result = await manager.enterSafeMode();
    assert.deepEqual(result.unloaded, ['ext.spoof']);
    assert.equal(manager.has('ext.spoof'), false);
});

test('an enable in flight when safe mode runs neutralizes itself', async () => {
    const code = 'export default {};';
    const integrity = await computeCodeIntegrity(code);
    const { manager } = managerWithStorage(
        [{ id: 'ext.slowmod', kind: 'code', code, integrity }],
        ['ext.slowmod']
    );
    manager._prepareCode = async () => ({
        id: 'ext.slowmod', def: {}, integrity,
        manifest: { id: 'ext.slowmod', type: 'user', source: 'inline' }
    });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const original = manager.loadOrReloadFromCode.bind(manager);
    manager.loadOrReloadFromCode = async (...args) => {
        await gate;
        return original(...args);
    };

    const enabling = manager.enableInstalled('ext.slowmod');
    await Promise.resolve(); // let enableInstalled clear the flag and block
    await manager.enterSafeMode();
    release();

    await assert.rejects(enabling, /Safe mode was activated/);
    assert.equal(manager.has('ext.slowmod'), false,
        'the late load was unloaded again');
    assert.ok(manager.getDisabledIds().includes('ext.slowmod'),
        'the module stays disabled');
});

test('a failed enableInstalled restores the disable flag', async () => {
    const { manager, getStored } = managerWithStorage(
        [{ id: 'ext.broken', kind: 'code', code: 'x', integrity: `sha256-${'0'.repeat(64)}` }],
        ['ext.broken']
    );
    const originalError = console.error;
    console.error = () => {};
    try {
        await assert.rejects(manager.enableInstalled('ext.broken'), /integrity/);
    } finally {
        console.error = originalError;
    }
    assert.deepEqual(getStored('disabledModules'), ['ext.broken'],
        'the flag that stopped the boot retry loop is back');
});

test('_recordInstall dedups by id and by url, stamps, sorts, and clears the disable flag', async () => {
    const { manager, getStored, failWrites } = managerWithStorage(
        [{ id: 'ext.old', url: '/modules/a.js' }],
        ['ext.new']
    );
    manager._recordInstall('ext.new', { url: '/modules/b.js' },
        { dependencies: ['ext.old'] });
    assert.deepEqual(getStored(), [
        { id: 'ext.old', url: '/modules/a.js' },
        { id: 'ext.new', url: '/modules/b.js', dependencies: ['ext.old'] }
    ], 'stamped and sorted after its dependency');
    assert.deepEqual(getStored('disabledModules'), [],
        'an explicit install is an explicit enable');

    // An id rename served from a known URL replaces the old record — one
    // file must never evaluate twice at boot.
    manager._recordInstall('ext.renamed', { url: '/modules/b.js' }, {});
    assert.deepEqual(getStored().map((entry) => entry.id), ['ext.old', 'ext.renamed']);

    failWrites.add('installedModules');
    assert.throws(() => manager._recordInstall('ext.other', { url: '/modules/c.js' }, {}),
        /could not be persisted/);
});

test('installFromCode clears a stale disable flag for the reinstalled id', async () => {
    const code = 'export default {};';
    const integrity = await computeCodeIntegrity(code);
    const { manager, getStored } = managerWithStorage([], ['ext.plugin']);
    manager._prepareCode = async () => ({
        id: 'ext.plugin', def: {}, integrity,
        manifest: { id: 'ext.plugin', type: 'user', source: 'inline' }
    });
    await manager.installFromCode(code, { id: 'ext.plugin' });
    assert.deepEqual(getStored('disabledModules'), []);
    assert.equal(manager.getState('ext.plugin'), 'active');
});

test('persist-flag changes without a runtime transition still emit events', async () => {
    const { manager, getStored } = managerWithStorage(
        [{ id: 'ext.flagged', url: '/modules/flagged.js' }]);
    await manager.loadModule('ext.flagged', {});
    await manager.setEnabled('ext.flagged', false); // runtime pause (e.g. auto-disable)

    const events = [];
    manager.on('module:disabled', (data) => events.push(['disabled', data]));
    manager.on('module:enabled', (data) => events.push(['enabled', data]));

    // Already DISABLED: no transition, but the flag moved — the UI must
    // hear it or the row keeps claiming "paused (this session only)".
    await manager.setEnabled('ext.flagged', false, { persist: true });
    assert.deepEqual(events, [['disabled', { id: 'ext.flagged', persisted: true }]]);
    assert.deepEqual(getStored('disabledModules'), ['ext.flagged']);
    assert.equal(manager.getState('ext.flagged'), 'disabled');

    // Symmetrically: ACTIVE with a flag; clearing it emits module:enabled.
    await manager.setEnabled('ext.flagged', true); // runtime resume, flag intact
    events.length = 0;
    await manager.setEnabled('ext.flagged', true, { persist: true });
    assert.deepEqual(events, [['enabled', { id: 'ext.flagged', persisted: true }]]);
    assert.deepEqual(getStored('disabledModules'), []);
});

test('a disabled core dependency does not block its dependents at boot', async () => {
    const code = 'export default {};';
    const integrity = await computeCodeIntegrity(code);
    const { manager } = managerWithStorage(
        [{
            id: 'ext.social', kind: 'code', code, integrity,
            dependencies: ['core.presence']
        }],
        ['core.presence']
    );
    // core.presence is loaded (disabled core modules still load, paused).
    await manager.loadModule('core.presence', {});
    manager._prepareCode = async () => ({
        id: 'ext.social', def: {}, integrity,
        manifest: { id: 'ext.social', type: 'user', source: 'inline' }
    });
    const errors = [];
    manager.on('module:error', (data) => errors.push(data.phase));

    await manager.loadInstalled();
    assert.equal(manager.getState('ext.social'), 'active',
        'the dependent loads normally');
    assert.deepEqual(errors, []);
});

test('checkInstalledOrder warns about disabled core dependencies', async () => {
    const { manager } = managerWithStorage(
        [{ id: 'ext.social', url: '/modules/social.js', dependencies: ['core.presence'] }],
        ['core.presence']
    );
    const violations = manager.checkInstalledOrder();
    assert.equal(violations.length, 1);
    assert.equal(violations[0].kind, 'disabled-dependency');
    assert.match(violations[0].message, /paused/);
});

test('the boot-time stamp refresh merges into fresh storage instead of clobbering it', async () => {
    const code = 'export default {};';
    const integrity = await computeCodeIntegrity(code);
    const { manager, getStored } = managerWithStorage([
        // Pre-feature record with no stamp: the boot refresh will stamp it.
        { id: 'ext.installer', kind: 'code', code, integrity }
    ]);
    // The stub manifest hard-depends on core.ui; satisfy the load check.
    manager.modules.set('core.ui', {});
    manager._prepareCode = async () => ({
        id: 'ext.installer',
        def: {
            // Simulates a module that installs a companion during its own
            // onLoad — a write that lands between the boot snapshot and the
            // end-of-boot stamp refresh.
            onLoad(grid) {
                const storage = grid.modules.get('core.storage');
                const current = storage.api.get('installedModules', []);
                storage.api.set('installedModules',
                    [...current, { id: 'ext.companion', url: '/modules/companion.js' }]);
            }
        },
        integrity,
        manifest: {
            id: 'ext.installer', type: 'user', source: 'inline',
            dependencies: ['core.ui']
        }
    });

    await manager.loadInstalled();

    const stored = getStored();
    assert.deepEqual(stored.map((entry) => entry.id), ['ext.installer', 'ext.companion'],
        'the record installed mid-boot survives the stamp refresh');
    assert.deepEqual(stored[0].dependencies, ['core.ui'],
        'the stamp itself was refreshed');
});

test('a vetoed enable restores the disable flag', async () => {
    const code = 'export default {};';
    const integrity = await computeCodeIntegrity(code);
    const { manager, getStored } = managerWithStorage(
        [{ id: 'ext.vetoed', kind: 'code', code, integrity }],
        ['ext.vetoed']
    );
    manager._prepareCode = async () => ({
        id: 'ext.vetoed', def: {}, integrity,
        manifest: { id: 'ext.vetoed', type: 'user', source: 'inline' }
    });
    // A module:load hook veto makes loadModule resolve null, not throw.
    manager.hooks.register('module:load', () => null, { owner: 'test' });

    const originalWarn = console.warn;
    console.warn = () => {};
    try {
        await assert.rejects(manager.enableInstalled('ext.vetoed'), /vetoed/);
    } finally {
        console.warn = originalWarn;
    }
    assert.deepEqual(getStored('disabledModules'), ['ext.vetoed'],
        'the user\'s disabled state survives a vetoed enable');
    assert.equal(manager.has('ext.vetoed'), false);
});

test('safe mode never writes core ids into the disable list', async () => {
    const { manager, getStored } = managerWithStorage([
        // Legacy/hand-edited record with a core id: flagging it would pause
        // the REAL core module at every future boot.
        { id: 'core.legacy', url: '/modules/legacy.js' },
        { id: 'ext.plugin', url: '/modules/plugin.js' }
    ]);
    const result = await manager.enterSafeMode();
    assert.deepEqual(result.disabledPersisted, ['ext.plugin']);
    assert.deepEqual(getStored('disabledModules'), ['ext.plugin']);
});

test('applyPersistedDisabled ignores essential ids from a corrupt list', async () => {
    const { manager } = managerWithStorage([], ['core.ui', 'ext.paused']);
    await manager.loadModule('core.ui', {});
    await manager.loadModule('ext.paused', {});

    const originalWarn = console.warn;
    console.warn = () => {};
    try {
        await manager.applyPersistedDisabled();
    } finally {
        console.warn = originalWarn;
    }
    assert.equal(manager.getState('core.ui'), 'active',
        'an essential module is never paused from persisted state');
    assert.equal(manager.getState('ext.paused'), 'disabled');
});

test('install records the URL risk scan under the resolved id before use', async () => {
    const { manager, getStored } = managerWithStorage();
    const events = [];
    manager.on('module:scan', (event) => events.push(event));
    const findings = [{
        rule: 'dynamic-code',
        severity: 'high',
        message: 'Builds and runs code at runtime (eval) — what executes may not be the source reviewed here.',
        count: 1,
        lines: [3]
    }];
    manager._scannedImportFromURL = async (url) => {
        assert.equal(url, '/modules/risky.js');
        return { def: {}, manifest: { id: 'ext.risky' }, findings };
    };

    const originalWarn = console.warn;
    console.warn = () => {};
    try {
        await manager.install('/modules/risky.js');
    } finally {
        console.warn = originalWarn;
    }

    assert.deepEqual(events, [{ id: 'ext.risky', origin: 'install', findings }]);
    assert.equal(getStored()[0].id, 'ext.risky');

    const result = manager.getScanResult('ext.risky');
    assert.equal(result.origin, 'install');
    assert.deepEqual(result.findings, findings);
    // Returned findings are copies: mutating them must not poison the store.
    result.findings[0].severity = 'info';
    result.findings[0].lines.push(99);
    assert.equal(manager.getScanResult('ext.risky').findings[0].severity, 'high');
    assert.deepEqual(manager.getScanResult('ext.risky').findings[0].lines, [3]);

    await manager.uninstall('ext.risky');
    assert.equal(manager.getScanResult('ext.risky'), null,
        'uninstall drops the stored scan');
});

test('boot loads of installed URL modules record a boot-origin scan', async () => {
    const { manager } = managerWithStorage([
        { id: 'ext.pinned-url', url: '/modules/pinned.js' }
    ]);
    manager._scannedImportFromURL = async () => ({
        def: {},
        manifest: {},
        findings: []
    });
    await manager.loadInstalled();
    assert.equal(manager.has('ext.pinned-url'), true);
    assert.deepEqual(manager.getScanResult('ext.pinned-url'),
        { origin: 'boot', findings: [] });
});

test('rescanInstalled scans pinned bytes without evaluating or changing runtime state', async () => {
    const code =
        'globalThis.__rescanMustNotRun = true;\n' +
        'export default { onLoad() { fetch("https://example.test"); } };';
    const integrity = await computeCodeIntegrity(code);
    const { manager } = managerWithStorage([
        { id: 'ext.rescan', kind: 'code', code, integrity }
    ]);
    const events = [];
    manager.on('module:scan', (event) => events.push(event));
    delete globalThis.__rescanMustNotRun;

    const result = await manager.rescanInstalled('ext.rescan');

    assert.equal(globalThis.__rescanMustNotRun, undefined,
        'a manual rescan never imports or evaluates installed source');
    assert.equal(manager.has('ext.rescan'), false,
        'rescanning an unloaded install does not start it');
    assert.equal(result.origin, 'rescan');
    assert.equal(result.source, code,
        'the exact scanned bytes are returned for immediate review');
    assert.ok(result.findings.some((finding) => finding.rule === 'network'));
    assert.equal(events.length, 1);
    assert.equal(events[0].id, 'ext.rescan');
    assert.equal(events[0].origin, 'rescan');

    await assert.rejects(
        manager.rescanInstalled('ext.missing'),
        /not installed/
    );
});

test('rescanning a live URL keeps the running scan and stores next-load source separately', async (t) => {
    const url = 'https://example.test/live.js';
    const { manager } = managerWithStorage([{ id: 'ext.live', url }]);
    const runningFindings = [{
        rule: 'dynamic-code',
        severity: 'high',
        message: 'Builds and runs code at runtime (eval).',
        count: 1,
        lines: [3]
    }];
    manager._recordScan('ext.live', runningFindings, 'load');
    await manager.loadModule('ext.live', {}, { source: url });

    const previousFetch = globalThis.fetch;
    t.after(() => {
        if (previousFetch === undefined) delete globalThis.fetch;
        else globalThis.fetch = previousFetch;
    });
    globalThis.fetch = async (requested, options) => {
        assert.equal(requested, url);
        assert.equal(options.cache, 'no-store');
        return {
            ok: true,
            async text() {
                return 'export default {};';
            }
        };
    };
    const sourceEvents = [];
    manager.on('module:source-scan', (event) => sourceEvents.push(event));

    const result = await manager.rescanInstalled('ext.live');

    assert.deepEqual(result, {
        origin: 'rescan',
        findings: [],
        source: 'export default {};'
    });
    assert.deepEqual(manager.getScanResult('ext.live'),
        { origin: 'load', findings: runningFindings },
        'a clean next-load source cannot clear the high-risk running scan');
    assert.deepEqual(manager.getInstalledSourceScanResult('ext.live'),
        { origin: 'rescan', findings: [] });
    assert.equal(sourceEvents.length, 1);

    manager._scannedImportFromURL = async () => ({
        def: {},
        manifest: {},
        findings: []
    });
    await manager.reloadModule('ext.live');
    assert.equal(manager.getInstalledSourceScanResult('ext.live'), null,
        'a successful runtime scan supersedes the next-load source result');
    assert.deepEqual(manager.getScanResult('ext.live'),
        { origin: 'reload', findings: [] });
});

test('rescanInstalled bounds changed URL source before scanning or previewing it', async (t) => {
    const url = 'https://example.test/oversized.js';
    const { manager } = managerWithStorage([{ id: 'ext.oversized', url }]);
    const previousFetch = globalThis.fetch;
    t.after(() => {
        if (previousFetch === undefined) delete globalThis.fetch;
        else globalThis.fetch = previousFetch;
    });
    globalThis.fetch = async () =>
        new Response('x'.repeat((1024 * 1024) + 1), { status: 200 });

    await assert.rejects(
        manager.rescanInstalled('ext.oversized'),
        /too large \(maximum 1 MiB\)/
    );
    assert.equal(manager.getScanResult('ext.oversized'), null);
    assert.equal(manager.getInstalledSourceScanResult('ext.oversized'), null);
});

test('rescanInstalled refuses tampered pinned source before recording a new result', async () => {
    const code = 'export default {};';
    const { manager } = managerWithStorage([
        {
            id: 'ext.tampered',
            kind: 'code',
            code,
            integrity: `sha256-${'0'.repeat(64)}`
        }
    ]);
    manager._recordScan('ext.tampered', [], 'boot');

    await assert.rejects(
        manager.rescanInstalled('ext.tampered'),
        /integrity mismatch/
    );
    assert.deepEqual(manager.getScanResult('ext.tampered'),
        { origin: 'boot', findings: [] },
        'the last trusted result remains visible when rescan integrity fails');
});

test('a scan with no high findings reports through console.info, not warn', () => {
    const manager = new ModuleManager({ profileManager: null });
    const warned = [];
    const informed = [];
    const originalWarn = console.warn;
    const originalInfo = console.info;
    console.warn = (...args) => warned.push(args.join(' '));
    console.info = (...args) => informed.push(args.join(' '));
    try {
        manager._recordScan('ext.chatty', [{
            rule: 'network', severity: 'caution',
            message: 'Talks to the network (fetch) — data can leave this machine.',
            count: 1, lines: [2]
        }], 'load');
        manager._recordScan('ext.quiet', [], 'load');
    } finally {
        console.warn = originalWarn;
        console.info = originalInfo;
    }
    assert.equal(warned.length, 0);
    assert.equal(informed.length, 1);
    assert.match(informed[0], /1 caution/);
    assert.equal(manager.getScanResult('ext.quiet').findings.length, 0,
        'clean scans are recorded silently');
});

test('the scoped module facade exposes scan management used by the Cyberdeck', async () => {
    const manager = new ModuleManager({ profileManager: null });
    manager._recordScan('ext.seen', [], 'load');
    manager.rescanInstalled = async (id) => ({ id, origin: 'rescan', findings: [] });
    const context = new ModuleContext(manager, 'ext.viewer');
    const scoped = createScopedGrid({ profileManager: null }, manager, context);
    assert.deepEqual(scoped.modules.getScanResult('ext.seen'),
        { origin: 'load', findings: [] });
    assert.equal(scoped.modules.getScanResult('ext.never'), null);
    assert.equal(scoped.modules.getInstalledSourceScanResult('ext.never'), null);
    assert.deepEqual(await scoped.modules.rescanInstalled('ext.seen'),
        { id: 'ext.seen', origin: 'rescan', findings: [] });
    context.dispose();
});

function spaceModuleFixture() {
    const fixture = managerWithStorage();
    const { manager } = fixture;
    const events = [];
    const id = 'ext.space-game';
    let context = { type: 'visiting', owner: 'host', targetLayer: 7 };
    let components = [{ id: 'game', type: 'space-required-module', enabled: true,
        properties: { moduleId: id, forceEnable: true } }];
    manager.modules.set('core.spaces', { api: {
        getContext: () => ({ ...context }), getActiveLayer: () => -2,
        getSpaceComponents: () => components
    } });
    const definition = {
        onLoad() { events.push(['load', manager.getDisabledIds().includes(id)]); },
        onEnable() { events.push(['enable']); }, onDisable() { events.push(['disable']); }
    };
    manager._prepareCode = async (code) => ({ id, def: definition,
        integrity: await computeCodeIntegrity(code), manifest: { id, type: 'user' } });
    manager._loadInstalledEntry = async () => manager.loadModule(id, definition, { id, type: 'user' });
    const options = { id, space: { owner: 'host', layerId: 7 }, componentId: 'game', code: 'reviewed-source' };
    const leave = async () => {
        context = { type: 'personal', owner: 'me', targetLayer: 0 };
        components = [];
        manager.emit('context:changed', context);
        await manager.spaceModuleUsage.queue;
    };
    return { ...fixture, events, id, definition, options, leave,
        setComponents: (next) => { components = next; } };
}

test('space downloads are retained disabled at launch, activated temporarily, and disabled on departure', async () => {
    const f = spaceModuleFixture();
    assert.equal(await f.manager.acquireSpaceModule(f.options), true);
    assert.equal(f.manager.getState(f.id), 'active');
    assert.deepEqual(f.events[0], ['load', true], 'off-at-launch is persisted before any module onLoad code runs');
    assert.equal(f.getStored()[0].code, 'reviewed-source');
    assert.ok(f.manager.getDisabledIds().includes(f.id));
    assert.equal(f.manager.getSpaceModuleUsage(f.id).count, 1);
    await f.leave();
    assert.equal(f.manager.has(f.id), false);
    assert.equal(f.getStored()[0].code, 'reviewed-source', 'leaving does not uninstall the received source');
    const restart = managerWithStorage(f.getStored(), f.manager.getDisabledIds()).manager;
    restart._loadInstalledEntry = () => assert.fail('received modules must not evaluate on the next boot');
    await restart.loadInstalled();
    assert.equal(restart.has(f.id), false);
});

test('force-enable off retains the reviewed module without activating it for the space', async () => {
    const f = spaceModuleFixture();
    assert.equal(await f.manager.acquireSpaceModule({ ...f.options, forceEnable: false }), true);
    assert.equal(f.manager.has(f.id), false);
    assert.deepEqual(f.events, [], 'force-enable off never imports or initializes the source');
    assert.ok(f.manager.getDisabledIds().includes(f.id));
    assert.equal(f.manager.getSpaceModuleUsage(f.id), null);
    assert.equal(f.getStored()[0].code, 'reviewed-source');
});

test('space use preserves an already personally enabled module', async () => {
    const f = spaceModuleFixture();
    await f.manager.loadModule(f.id, f.definition);
    await f.manager.acquireSpaceModule({ ...f.options, code: undefined });
    await f.leave();
    assert.equal(f.manager.getState(f.id), 'active');
    assert.equal(f.events.some(([event]) => event === 'disable'), false);
});

for (const stopped of ['unloaded', 'paused']) {
    test(`space use preserves the saved enabled preference of a personally ${stopped} install`, async () => {
        const f = spaceModuleFixture();
        await f.manager.installFromCode(f.options.code, { id: f.id });
        if (stopped === 'unloaded') await f.manager.unloadModule(f.id); // Cyberdeck Stop now
        else await f.manager.setEnabled(f.id, false); // Session-only pause
        assert.equal(f.manager.getDisabledIds().includes(f.id), false);
        await f.manager.acquireSpaceModule({ ...f.options, code: undefined });
        assert.equal(f.manager.getSpaceModuleUsage(f.id).keepEnabled, true);
        assert.equal(f.manager.getDisabledIds().includes(f.id), false);
        await f.leave();
        assert.equal(f.manager.getState(f.id), 'active');
        assert.equal(f.manager.getDisabledIds().includes(f.id), false);
        const restart = managerWithStorage(f.getStored(), f.manager.getDisabledIds()).manager;
        let bootLoads = 0;
        restart._loadInstalledEntry = async (entry) => {
            bootLoads++;
            return restart.loadModule(entry.id, f.definition);
        };
        await restart.loadInstalled();
        assert.equal(bootLoads, 1, 'personally enabled install is still loaded on next boot');
        assert.equal(restart.getState(f.id), 'active');
    });
}

test('disabling a required space module warns, can be cancelled, and an explicit re-enable makes it personal', async () => {
    const f = spaceModuleFixture();
    let accept = false;
    const prompts = [];
    f.manager.modules.set('core.ui', { api: { confirm: async (options) => {
        prompts.push(options); return accept;
    } } });
    await f.manager.acquireSpaceModule(f.options);
    assert.equal(await f.manager.setEnabled(f.id, false, { persist: true }), false);
    assert.equal(f.manager.getState(f.id), 'active');
    assert.match(prompts[0].message, /may break its game mode/);
    accept = true;
    await f.manager.setEnabled(f.id, false, { persist: true });
    assert.equal(f.manager.has(f.id), false);
    await f.manager.acquireSpaceModule(f.options);
    assert.equal(f.manager.has(f.id), false, 'a confirmed manual override survives component reconciliation');
    await f.manager.enableInstalled(f.id);
    assert.equal(f.manager.getDisabledIds().includes(f.id), false);
    await f.leave();
    assert.equal(f.manager.getState(f.id), 'active', 'explicit off/on keeps the module enabled elsewhere');
});

test('keeping an already space-enabled module enabled does not require toggling it off first', async () => {
    const f = spaceModuleFixture();
    await f.manager.acquireSpaceModule(f.options);
    await f.manager.setEnabled(f.id, true, { persist: true });
    await f.leave();
    assert.equal(f.manager.getState(f.id), 'active');
    assert.equal(f.manager.getDisabledIds().includes(f.id), false);
});

test('failed joins release pending activation while retaining source disabled; a later join can reuse it', async () => {
    const f = spaceModuleFixture();
    await f.manager.acquireSpaceModule({ ...f.options, pending: true });
    assert.equal(f.manager.getSpaceModuleUsage(f.id), null, 'preflight is not yet a current-space requirement');
    await f.manager.finalizeSpaceModuleJoin(f.options.space, false);
    assert.equal(f.manager.has(f.id), false);
    await f.manager.acquireSpaceModule({ ...f.options, code: undefined, pending: true });
    await f.manager.finalizeSpaceModuleJoin(f.options.space, true);
    assert.equal(f.manager.getState(f.id), 'active');
    assert.equal(f.manager.getSpaceModuleUsage(f.id).count, 1);
    assert.equal(f.events.filter(([event]) => event === 'load').length, 2, 'retry initializes the retained reviewed source again');
    await f.leave();
    assert.equal(f.manager.has(f.id), false);
});

test('shared requirements and component reloads do not double-own or prematurely disable a module', async () => {
    const f = spaceModuleFixture();
    const second = { ...f.options, componentId: 'second' };
    f.setComponents(['game', 'second'].map((id) => ({ id, type: 'space-required-module',
        properties: { moduleId: f.id, forceEnable: true } })));
    await f.manager.acquireSpaceModule(f.options);
    await f.manager.acquireSpaceModule(f.options);
    await f.manager.acquireSpaceModule(second);
    assert.equal(f.manager.getSpaceModuleUsage(f.id).count, 2);
    f.setComponents([{ id: 'second', type: 'space-required-module', properties: { moduleId: f.id } }]);
    await f.manager.spaceModuleUsage.sync();
    assert.equal(f.manager.getState(f.id), 'active');
    assert.equal(f.manager.getSpaceModuleUsage(f.id).count, 1);
    await f.leave();
    assert.equal(f.events.filter(([event]) => event === 'disable').length, 1);
});

test('a cancelled in-flight receive cannot leave an enabled module or an activation claim behind', async () => {
    const f = spaceModuleFixture();
    let current = true;
    let resume;
    f.definition.onLoad = () => new Promise((resolve) => { resume = resolve; });
    const receive = f.manager.acquireSpaceModule({ ...f.options, isCurrent: () => current });
    while (!resume) await new Promise((resolve) => setImmediate(resolve));
    current = false;
    resume();
    assert.equal(await receive, false);
    assert.equal(f.manager.has(f.id), false);
    assert.equal(f.manager.getSpaceModuleUsage(f.id), null);
    assert.ok(f.manager.getDisabledIds().includes(f.id));
});

test('a failed receive restores profile install/disable records before reporting failure', async () => {
    const f = spaceModuleFixture();
    f.definition.onLoad = () => { throw new Error('bad game module'); };
    await assert.rejects(f.manager.acquireSpaceModule(f.options), /bad game module/);
    assert.deepEqual(f.getStored(), []);
    assert.deepEqual(f.manager.getDisabledIds(), []);
    assert.equal(f.manager.spaceModuleUsage.records.size, 0);
    assert.equal(f.manager.spaceModuleUsage.claims.size, 0);
});

test('hot reload is not a personal enable choice for a borrowed space module', async () => {
    const f = spaceModuleFixture();
    await f.manager.acquireSpaceModule(f.options);
    await f.manager.reloadModule(f.id, f.definition, { id: f.id, type: 'user' });
    assert.ok(f.manager.getDisabledIds().includes(f.id));
    await f.leave();
    assert.equal(f.manager.has(f.id), false);
});

test('space cleanup unloads modules even when they implement no disable hook', async () => {
    const f = spaceModuleFixture();
    delete f.definition.onDisable;
    let cleaned = 0;
    f.definition.onLoad = (_grid, ctx) => ctx.use(() => { cleaned++; });
    await f.manager.acquireSpaceModule(f.options);
    await f.leave();
    assert.equal(cleaned, 1);
    assert.equal(f.manager.has(f.id), false);
});

test('safe mode during an inactive receive cannot persist newly enabled source afterward', async () => {
    const f = spaceModuleFixture();
    const retain = f.manager._retainSpaceModuleSource.bind(f.manager);
    let resume;
    f.manager._retainSpaceModuleSource = async (...args) => {
        await new Promise((resolve) => { resume = resolve; });
        return retain(...args);
    };
    const receive = f.manager.acquireSpaceModule({ ...f.options, forceEnable: false });
    while (!resume) await new Promise((resolve) => setImmediate(resolve));
    await f.manager.enterSafeMode();
    resume();
    await assert.rejects(receive, /blocked/);
    assert.equal(f.manager.has(f.id), false);
    assert.deepEqual(f.getStored(), []);
});

test('a cached space load completing after safe mode cannot reactivate an external module', async () => {
    const f = spaceModuleFixture();
    await f.manager.acquireSpaceModule({ ...f.options, forceEnable: false });
    let resume;
    f.definition.onLoad = () => new Promise((resolve) => { resume = resolve; });
    const enable = f.manager.acquireSpaceModule({ ...f.options, code: undefined });
    while (!resume) await new Promise((resolve) => setImmediate(resolve));
    await f.manager.enterSafeMode();
    resume();
    assert.equal(await enable, false);
    assert.equal(f.manager.has(f.id), false);
    assert.ok(f.manager.getDisabledIds().includes(f.id));
});

test('failed joins clean up prepared dependent modules before their dependencies', async () => {
    const f = spaceModuleFixture();
    const dependentId = 'ext.space-mode';
    const unloaded = [];
    f.manager._prepareCode = async (code, options) => ({ id: options.id,
        def: { onUnload() { unloaded.push(options.id); } },
        integrity: await computeCodeIntegrity(code),
        manifest: { id: options.id, type: 'user',
            ...(options.id === dependentId ? { dependencies: [f.id] } : {}) }
    });
    await f.manager.acquireSpaceModule({ ...f.options, pending: true });
    await f.manager.acquireSpaceModule({ ...f.options, id: dependentId, componentId: 'mode', pending: true, code: 'mode-source' });
    await f.manager.finalizeSpaceModuleJoin(f.options.space, false);
    assert.deepEqual(unloaded, [dependentId, f.id]);
    assert.equal(f.manager.has(f.id), false);
    assert.equal(f.manager.has(dependentId), false);
    assert.equal(f.manager.spaceModuleUsage.claims.size, 0);
    assert.equal(f.manager.spaceModuleUsage.records.size, 0);
    assert.ok(f.manager.getDisabledIds().includes(f.id));
    assert.ok(f.manager.getDisabledIds().includes(dependentId));
});

test('one component can claim several modules and release a removed list entry independently', async () => {
    const f = spaceModuleFixture();
    const secondId = 'ext.second-game';
    f.setComponents([{ id: 'game', type: 'space-required-module', properties: {
        modules: [{ moduleId: f.id }, { moduleId: secondId }], forceEnable: true
    } }]);
    await f.manager.acquireSpaceModule(f.options);
    f.manager._prepareCode = async () => ({ id: secondId, def: f.definition,
        integrity: await computeCodeIntegrity('second'), manifest: { id: secondId, type: 'user' } });
    await f.manager.acquireSpaceModule({ ...f.options, id: secondId, code: 'second' });
    assert.equal(f.manager.getSpaceModuleUsage(f.id).count, 1);
    assert.equal(f.manager.getSpaceModuleUsage(secondId).count, 1);
    f.setComponents([{ id: 'game', type: 'space-required-module', properties: {
        modules: [{ moduleId: secondId }], forceEnable: true
    } }]);
    await f.manager.spaceModuleUsage.sync();
    assert.equal(f.manager.has(f.id), false);
    assert.equal(f.manager.getState(secondId), 'active');
    await f.leave();
    assert.equal(f.manager.has(secondId), false);
});

test('a force-off requirement cannot disable a module still required by another card', async () => {
    const f = spaceModuleFixture();
    await f.manager.acquireSpaceModule(f.options);
    await f.manager.acquireSpaceModule({ ...f.options, componentId: 'optional', forceEnable: false });
    assert.equal(f.manager.getState(f.id), 'active');
    assert.equal(f.manager.getSpaceModuleUsage(f.id).count, 1);
    await f.leave();
    assert.equal(f.manager.has(f.id), false);
});
