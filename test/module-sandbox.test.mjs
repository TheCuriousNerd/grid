// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ModuleManager, computeCodeIntegrity } from '../src/core/ModuleManager.js';
import { selectRuntime, SandboxBroker, sandboxDefinition, executionMode } from '../src/core/ModuleSandbox.js';
const declaration = '// grid-runtime: {"mode":"sandbox-v1","id":"ext.test","permissions":["ui.text"]}\n';
test('legacy source and exported runtime claims default to unrestricted for everyone', () => {
    assert.equal(selectRuntime('export const manifest = {runtime:"sandbox-v1"};'), null);
    assert.equal(selectRuntime('anything', 'unrestricted'), null);
    assert.equal(executionMode({}), 'unrestricted');
});
test('sandbox selection is data before evaluation, rejects unknown modes and capabilities', () => {
    assert.equal(selectRuntime(declaration).id, 'ext.test');
    assert.throws(() => selectRuntime('globalThis.executed = true;', 'sandbox-v1'), /requires/);
    assert.throws(() => selectRuntime(declaration.replace('sandbox-v1', 'future')), /Unsupported/);
    assert.throws(() => selectRuntime(declaration.replace('ui.text', 'engine')), /permission/);
    assert.throws(() => selectRuntime(declaration, 'future'), /Unsupported/);
});
test('BOM-prefixed sandbox declarations select isolation before top-level code', async () => {
    const code = '\uFEFF' + declaration + 'globalThis.__sandboxEscaped = true; export default {onLoad(){}}';
    assert.equal(selectRuntime(code).id, 'ext.test');
    const manager = new ModuleManager({});
    await assert.rejects(manager.loadFromCode(code), /unavailable/);
    assert.equal(globalThis.__sandboxEscaped, undefined);
    assert.equal(manager.has('ext.test'), false);
});
test('unsupported sandbox fails before module top-level execution and never falls back', async () => {
    const manager = new ModuleManager({});
    const code = declaration + 'globalThis.__sandboxEscaped = true; export default {onLoad(){}}';
    await assert.rejects(manager.loadFromCode(code), /unavailable/);
    assert.equal(globalThis.__sandboxEscaped, undefined);
    assert.equal(manager.has('ext.test'), false);
    const prepared = await manager._prepareCode(code, {id:'ext.test'});
    assert.equal(executionMode(prepared.def), 'sandbox-v1');
    assert.ok(manager.getScanResult('ext.test'), 'scanner stays advisory and available');
});
test('persisted and reload sandbox selections cannot silently import changed source unrestricted', async () => {
    const manager = new ModuleManager({});
    await assert.rejects(manager._prepareCode('globalThis.__sandboxEscaped=true', {id:'ext.test', runtime:'sandbox-v1'}), /requires/);
    await assert.rejects(manager._importExternal(declaration, {id:'ext.forged'}), /differs/);
    assert.equal(globalThis.__sandboxEscaped, undefined);
});
function broker(permissions=['ui.text']) {
    let current = true;
    const actions = [];
    const instance = new SandboxBroker({permissions,isCurrent:()=>current,openPanel:(title,text)=>{
        actions.push(['open',title,text]);
        return {update:value=>actions.push(['update',value]),close:()=>actions.push(['close'])};
    }});
    return {instance,actions,stale:()=>{current=false}};
}
let requestSequence=0;
const packet = (op,args,request=++requestSequence)=>({request,op,args});
test('broker enforces named operations, permission, caller schema, sizes and opaque per-generation handles', () => {
    const a=broker(), b=broker();
    const handle=a.instance.dispatch(packet('ui.open',{title:'test',text:'<script>text only</script>'}));
    assert.throws(()=>b.instance.dispatch(packet('ui.update',{handle,text:'forged'})), /stale/);
    assert.throws(()=>a.instance.dispatch({...packet('ui.close',{handle}),moduleId:'ext.victim'}), /Invalid/);
    assert.throws(()=>a.instance.dispatch(packet('engine.call',{})), /Unknown/);
    assert.throws(()=>a.instance.dispatch(packet('ui.update',{handle,text:'x'.repeat(8193)})), /Invalid/);
    assert.throws(()=>broker([]).instance.dispatch(packet('ui.open',{title:'x',text:'x'})), /permission/);
    a.instance.dispatch(packet('ui.update',{handle,text:'updated'}));
    a.instance.dispatch(packet('ui.close',{handle}));
    assert.throws(()=>a.instance.dispatch(packet('ui.close',{handle})), /stale/);
    assert.deepEqual(a.actions.at(-1), ['close']);
    const replay=packet('ui.open',{title:'x',text:'y'});
    a.instance.dispatch(replay);
    assert.throws(()=>a.instance.dispatch(replay),/Stale/);
});
test('revocation closes owned panels and stale profile/lifecycle requests cannot affect replacement', () => {
    const a=broker();
    const handle=a.instance.dispatch(packet('ui.open',{title:'a',text:'b'}));
    a.stale();
    assert.throws(()=>a.instance.dispatch(packet('ui.update',{handle,text:'late'})), /revoked/);
    assert.equal(a.instance.handles.size,0);
    assert.deepEqual(a.actions.at(-1),['close']);
    assert.throws(()=>a.instance.dispatch(packet('ui.open',{title:'a',text:'b'})), /revoked/);
});
test('quotas bound UI and message work', () => {
    const {instance}=broker();
    instance.dispatch(packet('ui.open',{title:'1',text:''}));
    instance.dispatch(packet('ui.open',{title:'2',text:''}));
    assert.throws(()=>instance.dispatch(packet('ui.open',{title:'3',text:''})), /quota/);
    assert.throws(()=>instance.dispatch(packet('ui.open',{title:'1',text:'x'.repeat(21000)})), /Invalid/);
    for(let i=0;i<60;i++) try{instance.dispatch(packet('unknown',{}))}catch{}
    assert.throws(()=>instance.dispatch(packet('unknown',{})), /rate/);
});
test('legacy exported runtime labels do not select or pin a sandbox', async () => {
    const manager = new ModuleManager({});
    await manager.loadModule('ext.legacy-label', {}, {runtime:'custom-legacy-label',source:'/old.js'});
    let selected;
    manager._scannedImportFromURL=async(url,options)=>{selected=options.runtime;return{def:{},manifest:{},findings:[]}};
    await manager.reloadModule('ext.legacy-label');
    assert.equal(selected,undefined);
    assert.equal(manager.getExecutionMode('ext.legacy-label'),'unrestricted');
});

function pinnedManager(entries = []) {
    let stored = structuredClone(entries);
    let writesFail = false;
    const manager = new ModuleManager({});
    manager.modules.set('core.storage', { api: {
        get: (key, fallback) => key === 'installedModules' ? structuredClone(stored) : fallback,
        set: (key, value) => { if (writesFail) return false; if (key === 'installedModules') stored = structuredClone(value); return true; }
    } });
    return { manager, installed: () => structuredClone(stored), failWrites: value => { writesFail = value; } };
}
function rememberSandbox(manager, id = 'ext.test', source = 'inline') {
    manager.modules.set(id, sandboxDefinition(declaration, { id, permissions: ['ui.text'] }));
    manager.manifests.set(id, { id, source });
}

test('source reload without a pre-evaluation target cannot downgrade a sandbox through exported manifest.id', async () => {
    for (const method of ['reloadFromCode', 'loadOrReloadFromCode']) {
        const { manager } = pinnedManager(); rememberSandbox(manager);
        let evaluated = false;
        manager._importExternal = async () => { evaluated = true; throw Error('source evaluated'); };
        await assert.rejects(manager[method]('globalThis.__sandboxEscaped=true; export const manifest={id:"ext.test"}; export default {}'), /explicit target id/);
        assert.equal(evaluated, false, 'reject before the JavaScript import, not after reading an exported id');
        assert.equal(manager.getExecutionMode('ext.test'), 'sandbox-v1');
    }
});

test('sandbox declarations safely supply omitted reload ids while legacy-only reloads remain unrestricted by default', async () => {
    const { manager } = pinnedManager(); rememberSandbox(manager);
    let reloaded;
    manager.reloadModule = async (id, def) => { reloaded = id; return def; };
    const result = await manager.reloadFromCode(declaration + 'export default {onLoad(){}}');
    assert.equal(reloaded, 'ext.test'); assert.equal(executionMode(result), 'sandbox-v1');
    const legacy = new ModuleManager({});
    await legacy.loadModule('ext.legacy', {});
    legacy._importExternal = async (_code, options) => { assert.equal(options.runtime, undefined); return { def: {}, manifest: { id: 'ext.legacy' } }; };
    legacy.reloadModule = async (id, def) => { assert.equal(id, 'ext.legacy'); return def; };
    assert.equal(executionMode(await legacy.reloadFromCode('export const manifest={id:"ext.legacy"}; export default {}')), 'unrestricted');
});

test('source runtime pins survive unload and explicit unrestricted reloads require actual reinstall', async () => {
    const { manager } = pinnedManager([{ id: 'ext.test', kind: 'code', runtime: 'sandbox-v1' }]);
    await assert.rejects(manager._prepareCode('globalThis.__sandboxEscaped=true; export default {}', { id: 'ext.test' }), /requires a first-line/);
    await assert.rejects(manager.reloadFromCode('globalThis.__sandboxEscaped=true; export default {}', { id: 'ext.test', runtime: 'unrestricted' }), /explicit reinstall/);
    assert.equal(globalThis.__sandboxEscaped, undefined);
});

test('URL loads inherit runtime from installed URL and loaded source before evaluating changed bytes', async () => {
    const originalFetch = globalThis.fetch;
    try {
        globalThis.fetch = async () => new Response('globalThis.__sandboxEscaped=true; export default {}');
        for (const installed of [true, false]) {
            const { manager } = pinnedManager(installed ? [{ id: 'ext.test', url: '/module.js', runtime: 'sandbox-v1' }] : []);
            if (!installed) rememberSandbox(manager, 'ext.test', '/module.js');
            await assert.rejects(manager.loadFromURL('/module.js'), /requires a first-line/);
            await assert.rejects(manager.loadFromURL('/module.js', { runtime: 'unrestricted' }), /explicit reinstall/);
        }
        assert.equal(globalThis.__sandboxEscaped, undefined);
    } finally { globalThis.fetch = originalFetch; }
});

test('explicit source reinstall can select unrestricted without preserving a stale sandbox record', async () => {
    const { manager, installed } = pinnedManager([{ id: 'ext.test', kind: 'code', runtime: 'sandbox-v1' }]);
    rememberSandbox(manager);
    const unrestricted = {};
    manager._importExternal = async (_code, options) => { assert.equal(options.runtime, 'unrestricted'); return { def: unrestricted, manifest: { id: 'ext.test' } }; };
    manager.reloadModule = async (id, def, manifest) => { manager.modules.set(id, def); manager.manifests.set(id, manifest); return def; };
    assert.equal(await manager.installFromCode('export default {}', { id: 'ext.test', runtime: 'unrestricted' }), unrestricted);
    assert.equal(installed()[0].runtime, undefined);
});

test('stopped sandbox updates retain their runtime pin and reject a missing declaration before evaluation', async () => {
    const previous = { id: 'ext.test', kind: 'code', code: declaration +
        "export const manifest={id:'ext.test',version:'1.0.0'};export default {};",
        version: '1.0.0', runtime: 'sandbox-v1' };
    const { manager, installed } = pinnedManager([previous]);
    const options = { id: 'ext.test', update: true, expectedInstall: JSON.stringify(previous) };
    const escaped = "globalThis.__sandboxEscaped=true;export const manifest={id:'ext.test',version:'2.0.0'};export default {};";
    await assert.rejects(manager.installFromCode(escaped, { ...options,
        integrity: await computeCodeIntegrity(escaped) }), /requires a first-line/);
    assert.equal(globalThis.__sandboxEscaped, undefined);
    assert.deepEqual(installed(), [previous]);
    const updated = declaration + "export const manifest={id:'ext.test',version:'2.0.0'};export default {};";
    await manager.installFromCode(updated, { ...options,
        integrity: await computeCodeIntegrity(updated) });
    assert.equal(installed()[0].runtime, 'sandbox-v1');
    assert.equal(installed()[0].version, '2.0.0');
    assert.equal(manager.has('ext.test'), false);
});

test('live sandbox upgrade stamps the installed runtime using the actual definition, never a legacy manifest claim', () => {
    const { manager, installed } = pinnedManager([{ id: 'ext.test', url: '/module.js' }, { id: 'ext.legacy-label', url: '/legacy.js' }]);
    rememberSandbox(manager, 'ext.test', '/module.js');
    manager._refreshInstalledStamp('ext.test');
    assert.equal(installed()[0].runtime, 'sandbox-v1');
    manager.modules.set('ext.legacy-label', {});
    manager.manifests.set('ext.legacy-label', { id: 'ext.legacy-label', runtime: 'sandbox-v1' });
    manager._refreshInstalledStamp('ext.legacy-label');
    assert.equal(installed()[1].runtime, undefined);
});

test('boot sandbox upgrades persist their runtime and next boot refuses a removed declaration', async () => {
    const originalFetch = globalThis.fetch;
    try {
        const { manager, installed } = pinnedManager([{ id: 'ext.test', url: '/module.js' }]);
        globalThis.fetch = async () => new Response(declaration + 'export default {onLoad(){}}');
        manager.loadModule = async (id, def, manifest) => { manager.modules.set(id, def); manager.manifests.set(id, manifest); return def; };
        await manager.loadInstalled();
        assert.equal(installed()[0].runtime, 'sandbox-v1');
        const { manager: next } = pinnedManager(installed());
        globalThis.fetch = async () => new Response('globalThis.__sandboxEscaped=true; export default {}');
        await assert.rejects(next._loadInstalledEntry(installed()[0]), /requires a first-line/);
        assert.equal(globalThis.__sandboxEscaped, undefined);
    } finally { globalThis.fetch = originalFetch; }
});

test('sandbox upgrade refuses execution if its URL runtime pin cannot be persisted', async () => {
    const originalFetch = globalThis.fetch;
    try {
        const { manager, installed, failWrites } = pinnedManager([{ id: 'ext.test', url: '/module.js' }]);
        globalThis.fetch = async () => new Response(declaration + 'globalThis.__sandboxEscaped=true; export default {onLoad(){}}');
        let loaded = false;
        manager.loadModule = async () => { loaded = true; throw Error('must not execute sandbox source'); };
        failWrites(true);
        await assert.rejects(manager.loadFromURL('/module.js', { id: 'ext.test' }), /persist sandbox runtime pin/);
        assert.equal(loaded, false); assert.equal(installed()[0].runtime, undefined);
        assert.equal(globalThis.__sandboxEscaped, undefined);
        failWrites(false);
        manager.loadModule = async (_id, def) => { loaded = true; assert.equal(installed()[0].runtime, 'sandbox-v1'); return def; };
        await manager.loadFromURL('/module.js', { id: 'ext.test' });
        assert.equal(loaded, true, 'retry runs only after its runtime pin is already durable');
    } finally { globalThis.fetch = originalFetch; }
});

test('source reload sandbox upgrade refuses a failed runtime pin before touching the old module', async () => {
    const { manager, installed, failWrites } = pinnedManager([{ id: 'ext.test', url: '/module.js' }]);
    const old = {}; manager.modules.set('ext.test', old);
    manager.manifests.set('ext.test', { id: 'ext.test', source: '/module.js' });
    let reloaded = false; manager.reloadModule = async () => { reloaded = true; };
    failWrites(true);
    await assert.rejects(manager.reloadFromCode(declaration + 'export default {onLoad(){}}', { id: 'ext.test' }), /persist sandbox runtime pin/);
    assert.equal(reloaded, false); assert.equal(manager.get('ext.test'), old); assert.equal(installed()[0].runtime, undefined);
});


test('host independently enforces capability permissions and concurrent request quota', async () => {
    const waits=[];
    const instance=new SandboxBroker({permissions:['storage'],isCurrent:()=>true,operations:{
        'storage.get':{permission:'storage',run:()=>new Promise(resolve=>waits.push(resolve))},
        'world.remove':{permission:'world.edit',run:()=>{throw new Error('must not run')}},
    }});
    assert.throws(()=>instance.dispatch(packet('world.remove',{entityId:'owned'})),/permission/);
    const calls=[];
    for(let i=0;i<32;i++) calls.push(instance.dispatch(packet('storage.get',{key:'x'})));
    assert.throws(()=>instance.dispatch(packet('storage.get',{key:'x'})),/concurrency/);
    waits.forEach(resolve=>resolve(null));await Promise.all(calls);assert.equal(instance.inFlight,0);
});
test('revoked asynchronous results never cross the broker into a replacement', async () => {
    let current=true,finish;
    const instance=new SandboxBroker({permissions:['storage'],isCurrent:()=>current,operations:{'storage.get':{permission:'storage',run:()=>new Promise(resolve=>{finish=resolve})}}});
    const call=instance.dispatch(packet('storage.get',{key:'x'}));current=false;finish({private:'old generation'});
    await assert.rejects(call,/revoked/);assert.equal(instance.inFlight,0);
});
