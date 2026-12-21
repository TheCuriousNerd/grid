// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { manifest as playerStatsManifest } from '../public/modules/player-stats/index.js';
import { BUNDLED_MODULES, catalogURL, parseModuleCatalog, discoverGitHubModules, loadModuleCatalog, moduleCatalogIcon, moduleSourceURL } from '../src/modules/core/ui/ModuleCatalog.js';
import { ModuleHubView } from '../src/modules/core/ui/ModuleHubView.js';
import { compareModuleVersions, inspectModuleMetadata } from '../src/core/ModuleVersion.js';

const index = modules => ({ format: 'grid-module-registry', version: 1, modules });
const entry = { id: 'ext.demo', name: 'Demo', repository: 'https://github.com/owner/demo' };

test('module versions compare numerically with prerelease precedence and ignore build labels', () => {
    for (const [newer, older] of [['1.10.0', '1.9.0'], ['2.0.0', '1.99.99'], ['1.0.0', '1.0.0-rc.2'],
        ['1.0.0-rc.10', '1.0.0-rc.9'], ['1.0.0-beta', '1.0.0-alpha'], ['v2.1', '2.0.9']]) {
        assert.equal(compareModuleVersions(newer, older), 1);
        assert.equal(compareModuleVersions(older, newer), -1);
    }
    assert.equal(compareModuleVersions('1.2.3+new', '1.2.3+old'), 0);
    for (const value of [undefined, 'latest', '1.0.0-rc.01', '1.0.0-', '1.0.0+x..y']) {
        assert.equal(compareModuleVersions(value, '1.0.0'), null);
    }
});

test('version discovery reads only literal manifest fields without executing source', () => {
    const source = `globalThis.__metadataMustNotRun = true;
        // export const manifest = {id:'ext.fake',version:'99.0.0'};
        const text = "version: '99.0.0'";
        export const manifest = { name: '}', nested: {version:'99.0.0'}, 'id':'ext.demo', version:'1.10.0', dependencies:['core.ui'] };`;
    assert.deepEqual(inspectModuleMetadata(source), { id: 'ext.demo', version: '1.10.0' });
    assert.deepEqual(inspectModuleMetadata(`const MODULE_ID='ext.demo'; const VERSION='2.0.0';
        export const manifest={id:MODULE_ID,version:VERSION};`), { id: 'ext.demo', version: '2.0.0' });
    assert.deepEqual(inspectModuleMetadata(`function misleading(){const VERSION='99.0.0';}
        export const manifest={id:'ext.demo',version:VERSION};`), {});
    assert.equal(globalThis.__metadataMustNotRun, undefined);
    for (const fields of ["id:'ext.demo', version:compute()", "id:'ext.demo', version:'1.0.0' + '.1'",
        "id:'ext.demo',version:'1.0.0',...overrides", "id:'ext.demo',version:'1.0.0',version:'2.0.0'",
        "id:'ext.demo',version:'1.0.0',['version']:'3.0.0'"]) {
        assert.deepEqual(inspectModuleMetadata(`export const manifest = {${fields}};`), {});
    }
});

test('constant metadata supports ASI while rejecting multiline expression continuations', () => {
    for (const separator of ['\n', '\r\n', ' /* comment\n */ ', '\n// comment\n', '\u2028', '\u2029']) {
        const source = `const MODULE_ID = 'ext.demo'${separator}const VERSION = '2.0.0'${separator}
            export const manifest = { id: MODULE_ID, version: VERSION }`;
        assert.deepEqual(inspectModuleMetadata(source), { id: 'ext.demo', version: '2.0.0' });
    }
    for (const continuation of ["+ '-rc.1'", '.trim()', '[0]', '(argument)', '`template`', 'in object', 'instanceof String']) {
        assert.deepEqual(inspectModuleMetadata(`const VERSION = '2.0.0'\n${continuation};
            export const manifest = { id: 'ext.demo', version: VERSION };`), {});
    }
    assert.deepEqual(inspectModuleMetadata(`const VERSION = '2.0.0' export const manifest = {id:'ext.demo',version:VERSION};`), {});
});

test('metadata inspection rejects accessor and method overrides while accepting ordinary get/set keys', () => {
    for (const property of ["get id(){return 'ext.other'}", 'set id(value){}',
        "get 'version'(){return '9.0.0'}", "get type(){return 'core'}",
        "get dependencies(){return ['ext.other']}", 'set loadAfter(value){}',
        'get dataLifecycle(){return true}', "id(){return 'ext.other'}",
        "async id(){return 'ext.other'}", "*id(){yield 'ext.other'}",
        "get ['id'](){return 'ext.other'}", "__proto__:{get type(){return 'core'}}"]) {
        const source = `export const manifest={id:'ext.demo',version:'2.0.0',${property}};export default {};`;
        assert.deepEqual(inspectModuleMetadata(source), {});
        assert.deepEqual(inspectModuleMetadata(source, { install: true }), {});
    }
    const source = `const helper='unrelated'; export const manifest={id:'ext.demo',version:'2.0.0',
        get:'ordinary property',set:'ordinary property',async:'ordinary property',helper};export default {};`;
    assert.deepEqual(inspectModuleMetadata(source), { id: 'ext.demo', version: '2.0.0' });
    assert.deepEqual(inspectModuleMetadata(source, { install: true }), { id: 'ext.demo', version: '2.0.0' });
});

test('staged metadata rejects escaped strings in fields, constraint keys and constant bindings', () => {
    const fixtures = [
        ['', String.raw`type:'\x63ore'`],
        ['', String.raw`type:'\u0063ore'`],
        ['', String.raw`type:'\u{63}ore'`],
        ['', String.raw`'t\x79pe':'core'`],
        ['', String.raw`'i\u0064':'ext.other'`],
        ['', String.raw`'vers\u0069on':'3.0.0'`],
        ['', String.raw`'\u005f_proto__':{type:'core'}`],
        ['', String.raw`dependencies:['ext.\x62ase']`],
        ['', String.raw`dependencies:{'ext.\u0062ase':'^1.0.0'}`],
        ['', String.raw`dependencies:{'ext.base':'\x5e1.0.0'}`],
        ['', String.raw`loadAfter:['ext.\u{62}ase']`],
        [String.raw`const TYPE='\x63ore';`, 'type:TYPE'],
        [String.raw`const BASE='ext.\u0062ase';`, 'dependencies:[BASE]'],
        [String.raw`const RANGE='\x5e1.0.0';`, "dependencies:{'ext.base':RANGE}"]
    ];
    for (const [prefix, fields] of fixtures) {
        assert.deepEqual(inspectModuleMetadata(`${prefix}export const manifest={id:'ext.demo',version:'2.0.0',${fields}};`,
            { install: true }), {}, fields);
    }
    for (const source of [String.raw`export const manifest={id:'ext.\u0064emo',version:'2.0.0'};`,
        String.raw`const VERSION='2.\x30.0';export const manifest={id:'ext.demo',version:VERSION};`]) {
        assert.deepEqual(inspectModuleMetadata(source), {});
    }
    const ordinary = String.raw`const NOTE='line\nnotes';export const manifest={id:'ext.demo',version:'2.0.0',description:NOTE};`;
    assert.deepEqual(inspectModuleMetadata(ordinary, { install: true }), { id: 'ext.demo', version: '2.0.0' });
});

test('staged metadata rejects manifest references throughout the source without evaluating mutations', () => {
    const declaration = `export const manifest={id:'ext.demo',version:'2.0.0',
        dependencies:['ext.base'],loadAfter:['ext.base'],dataLifecycle:false};`;
    for (const [prefix, suffix] of [
        ['', "manifest.id='ext.other';"],
        ['', "manifest['version']='9.0.0';"],
        ['', "manifest.type='core';"],
        ['', "manifest.dependencies.push('ext.missing');"],
        ['', "manifest.loadAfter[0]='ext.missing';"],
        ['', 'delete manifest.dataLifecycle;'],
        ['', "Object.assign(manifest,{id:'ext.other'});"],
        ['', "Object.defineProperty(manifest,'id',{value:'ext.other'});"],
        ['', "const alias=manifest;alias.id='ext.other';"],
        ['', "const {dependencies}=manifest;dependencies.push('ext.missing');"],
        ["function mutate(){manifest.id='ext.other';}", 'mutate();'],
        ['', "`${`${manifest.id='ext.other'}`}`;"],
        ['', String.raw`m\u0061nifest.id='ext.other';`],
        ['', `eval("mani"+"fest.id='ext.other'");`]
    ]) {
        const source = `${prefix}${declaration}${suffix}export default {};`;
        assert.deepEqual(inspectModuleMetadata(source), { id: 'ext.demo', version: '2.0.0' }, suffix);
        assert.deepEqual(inspectModuleMetadata(source, { install: true }), {}, suffix);
    }
    assert.deepEqual(inspectModuleMetadata(`export let manifest={id:'ext.demo',version:'2.0.0'};
        manifest={id:'ext.other',version:'2.0.0'};`, { install: true }), {});
    assert.deepEqual(inspectModuleMetadata(`export const manifest={id:'ext.demo',version:'2.0.0',
        helper:()=>manifest};`, { install: true }), {}, 'initializer expressions can expose the manifest too');
    assert.deepEqual(inspectModuleMetadata(`${declaration}export default {name:manifest.id};`,
        { install: true }), {}, 'even read-only references require a loaded update rather than guessing about aliases');
    const ordinary = `// manifest.id='ignored'; eval('ignored');
        const note="manifest.id='ignored'";
        ${declaration}export default {note, text:\`manifest.dependencies.push('ignored')\`};`;
    assert.deepEqual(inspectModuleMetadata(ordinary, { install: true }), {
        id: 'ext.demo', version: '2.0.0', dependencies: ['ext.base'], loadAfter: ['ext.base'], dataLifecycle: false
    });
});

test('recorded update channels exclude unrelated catalogs, including when the recorded source fails', async t => {
    const previousFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = previousFetch; });
    const registry = 'https://trusted.example/catalog.json';
    const foreignRegistry = 'https://unrelated.example/catalog.json';
    const url = 'https://trusted.example/demo.js';
    const foreignURL = 'https://unrelated.example/demo.js';
    const repository = { repository: 'https://github.com/owner/demo', path: 'module.js' };
    for (const saved of [{ registry }, { url }, repository, null]) {
        const record = { id: 'ext.demo', version: '1.0.0', ...(saved ? { updateSource: saved } : { url }) };
        const hub = new ModuleHubView({ modules: { getInstalled: () => [record] } }, () => {});
        t.after(() => hub.destroy());
        hub.registries = () => [registry, foreignRegistry];
        for (const [origin, sourceURL] of [[registry, url], [foreignRegistry, foreignURL]]) {
            hub.catalogs.set(origin, { modules: [{ id: record.id, name: 'Demo', url: sourceURL, origin,
                updateSource: { registry: origin } }] });
        }
        for (const unavailable of [false, true]) {
            const calls = [];
            globalThis.fetch = async address => {
                calls.push(address);
                if (address.includes('/commits/')) return new Response('a'.repeat(40));
                if (unavailable && address !== foreignURL) return new Response('', { status: 503 });
                const version = address === foreignURL ? '99.0.0' : '2.0.0';
                return new Response(`export const manifest={id:'ext.demo',version:'${version}'};export default {};`);
            };
            await hub.checkUpdates();
            assert.ok(!calls.includes(foreignURL), 'another registry sharing the id must never provide update bytes');
            if (unavailable) {
                assert.equal(hub.updateFor(record.id), null);
                assert.match(hub.updateMessage, /could not be checked/);
            } else {
                assert.equal(hub.updateFor(record.id).version, '2.0.0');
                assert.deepEqual(hub.updateFor(record.id).updateSource, saved || { url });
            }
        }
        if (saved?.registry) {
            hub.catalogs.get(registry).modules = [];
            globalThis.fetch = () => assert.fail('a missing recorded registry row must not switch catalogs');
            await hub.checkUpdates();
            assert.equal(hub.updateFor(record.id), null);
        }
    }
});

test('update checks recognize absolute same-origin HTTP installs and keep external HTTP blocked', async t => {
    const previousFetch = globalThis.fetch, previousLocation = globalThis.location;
    t.after(() => {
        globalThis.fetch = previousFetch;
        if (previousLocation === undefined) delete globalThis.location;
        else globalThis.location = previousLocation;
    });
    const origin = 'http://localhost:5173';
    globalThis.location = { origin };
    assert.equal(moduleSourceURL('/modules/demo.js'), `${origin}/modules/demo.js`);
    assert.equal(moduleSourceURL(`${origin}/modules/demo.js#review`), `${origin}/modules/demo.js`);
    assert.equal(moduleSourceURL('https://remote.example/demo.js'), 'https://remote.example/demo.js');
    for (const value of ['http://remote.example/demo.js', 'http://localhost:5174/modules/demo.js',
        'http://user:password@localhost:5173/modules/demo.js', '/\\remote.example/demo.js', '//remote.example/demo.js', 'javascript:alert(1)']) {
        assert.throws(() => moduleSourceURL(value));
    }
    const records = [
        { id: 'ext.demo', version: '1.0.0', url: `${origin}/modules/demo.js` },
        { id: 'ext.pinned', version: '1.0.0', updateSource: { url: `${origin}/modules/pinned.js` } },
        { id: 'ext.portable', version: '1.0.0', kind: 'code', artifact: { origin: `${origin}/modules/portable.js` } }
    ];
    const hub = new ModuleHubView({ modules: { getInstalled: () => records } }, () => {});
    t.after(() => hub.destroy());
    hub.registries = () => [];
    const calls = [];
    globalThis.fetch = async (address, options) => {
        calls.push(address);
        assert.equal(options.credentials, 'omit');
        assert.equal(options.redirect, 'error');
        const id = `ext.${new URL(address).pathname.split('/').pop().slice(0, -3)}`;
        return new Response(`const VERSION = '2.0.0'\nexport const manifest={id:'${id}',version:VERSION};export default {};`);
    };
    await hub.checkUpdates();
    assert.equal(calls.length, records.length);
    for (const record of records) assert.equal(hub.updateFor(record.id).version, '2.0.0');
    assert.match(hub.updateMessage, /3 module updates available$/);
});

test('update checks find bundled, registry and direct URL versions without executing any source', async t => {
    const previousFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = previousFetch; });
    const registry = 'https://example.com/catalog.json';
    const records = [
        { id: 'ext.hello-grid', version: '1.0.0', kind: 'code', code: 'old bundled source' },
        { id: 'ext.demo', version: '1.9.0', updateSource: { registry } },
        { id: 'ext.direct', version: '1.0.0', url: 'https://example.com/direct.js' },
        { id: 'ext.current', version: '2.0.0', url: 'https://example.com/current.js' },
        { id: 'ext.offline', version: '1.0.0', url: 'https://example.com/offline.js' }
    ];
    const hub = new ModuleHubView({ modules: {
        get: () => ({ api: { get: () => [registry] } }), getInstalled: () => records
    } }, (_entry, _signal, update) => { reviewed = update; });
    let reviewed;
    t.after(() => hub.destroy());
    for (const url of hub.registries()) hub.catalogs.set(url, { modules: url === registry ? [{
        id: 'ext.demo', name: 'Demo', url: 'https://example.com/demo.js', origin: registry, updateSource: { registry }
    }] : [] });
    globalThis.fetch = async (url, options) => {
        assert.equal(options.credentials, 'omit');
        assert.equal(options.redirect, 'error');
        if (url.endsWith('offline.js')) return new Response('', { status: 503 });
        const id = url.endsWith('hello-grid.js') ? 'ext.hello-grid' : `ext.${url.split('/').pop().slice(0, -3)}`;
        const version = id === 'ext.demo' ? '1.10.0' : id === 'ext.current' ? '1.0.0' : '2.0.0';
        return new Response(`globalThis.__updateMustNotRun = true; export const manifest={id:'${id}',version:'${version}'};export default {};`);
    };
    await hub.checkUpdates();
    assert.equal(globalThis.__updateMustNotRun, undefined);
    assert.equal(hub.updateFor('ext.hello-grid').version, '2.0.0');
    assert.equal(hub.updateFor('ext.demo').version, '1.10.0');
    assert.equal(hub.updateFor('ext.direct').version, '2.0.0');
    assert.equal(hub.updateFor('ext.current'), null, 'older releases are not updates');
    assert.equal(hub.updateFor('ext.offline'), null);
    assert.match(hub.updateMessage, /3 module updates available.*1 could not be checked/);
    await hub.reviewUpdate('ext.demo');
    assert.equal(reviewed.resolved.source.includes("version:'1.10.0'"), true);
    assert.deepEqual(reviewed.updateSource, { registry });
    records[1] = { ...records[1], version: '2.0.0' };
    assert.equal(hub.updateFor('ext.demo'), null, 'a changed installation invalidates a pending update');
});

test('update discovery rejects changed ids and integrity mismatches', async t => {
    const previousFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = previousFetch; });
    const hub = new ModuleHubView({ modules: {
        get: () => null, getInstalled: () => [{ id: 'ext.demo', version: '1.0.0' }]
    } }, () => assert.fail('discovery must not open review'));
    t.after(() => hub.destroy());
    for (const url of hub.registries()) hub.catalogs.set(url, { modules: [{
        id: 'ext.demo', name: 'Demo', url: 'https://example.com/demo.js', integrity: `sha256-${'0'.repeat(64)}`
    }] });
    for (const id of ['ext.other', 'ext.demo']) {
        globalThis.fetch = async () => new Response(`export const manifest={id:'${id}',version:'2.0.0'};export default {};`);
        await hub.checkUpdates();
        assert.equal(hub.updateFor('ext.demo'), null);
        assert.match(hub.updateMessage, /could not be checked/);
    }
});

test('catalog artwork accepts only known Grid tokens and falls back without losing the module', () => {
    assert.deepEqual(BUNDLED_MODULES.map(item => item.icon), ['grid:sparkles', 'grid:activity', 'grid:cube']);
    assert.equal(moduleCatalogIcon('grid:keyboard'), 'grid:keyboard');
    for (const icon of [undefined, null, {}, ['grid:code'], 1, 'code', 'grid:missing', 'grid:constructor', 'grid:toString', 'grid:hasOwnProperty', 'grid:code ', 'javascript:alert(1)', '<svg onload=alert(1)>', 'https://example.com/icon.svg']) {
        const parsed = parseModuleCatalog(index([{ ...entry, icon }]), 'fixture')[0];
        assert.equal(parsed.icon, 'grid:puzzle');
        assert.equal(parsed.id, entry.id);
    }
    assert.equal(parseModuleCatalog(index([{ ...entry, icon: 'grid:code' }]), 'fixture')[0].icon, 'grid:code');
});

test('GitHub addon discovery retains validated artwork without evaluating source', async t => {
    const previous = globalThis.fetch;
    t.after(() => { globalThis.fetch = previous; });
    for (const [icon, expected] of [['grid:sparkles', 'grid:sparkles'], ['<img src=x onerror=alert(1)>', 'grid:puzzle']]) {
        const calls = [];
        globalThis.fetch = async url => {
            calls.push(url);
            return new Response(url.includes('/commits/') ? 'f'.repeat(40) : JSON.stringify({ id: 'ext.demo', name: 'Demo', icon, client: { entry: 'index.js' } }));
        };
        const found = await discoverGitHubModules('https://github.com/owner/demo/blob/main/addon.json');
        assert.equal(found[0].icon, expected);
        assert.ok(!calls.some(url => url.endsWith('/index.js')));
    }
});

test('catalog validates external ids, duplicate ids, addresses, and metadata', () => {
    assert.equal(parseModuleCatalog(index([entry]), 'fixture')[0].id, 'ext.demo');
    for (const modules of [[{ ...entry, id: 'core.ui' }], [entry, entry], [{ ...entry, path: '../index.js' }], [{ ...entry, url: 'https://example.com/a.js' }]]) {
        assert.throws(() => parseModuleCatalog(index(modules), 'fixture'));
    }
    assert.throws(() => catalogURL('https://token@example.com/index.json'));
    assert.throws(() => catalogURL('javascript:alert(1)'));
    assert.throws(() => parseModuleCatalog(index(Array(201).fill(entry)), 'fixture'));
});

test('built-ins and additional registries stay available when default catalog is inaccessible', () => {
    let saved = [];
    const hub = new ModuleHubView({ modules: { get: () => ({ api: { get: () => saved, set: (_, value) => { saved = value; } } }) } }, () => {});
    hub.add('https://example.com/index.json');
    assert.ok(hub.registries().includes('https://example.com/index.json'));
    assert.deepEqual(hub.rows().map(row => row.id), BUNDLED_MODULES.map(row => row.id));
    hub.remove('https://example.com/index.json');
    assert.equal(saved.length, 0);
    hub.destroy();
});

test('GitHub repo discovery pins commit, reads manifests, and does not fetch or execute client code', async t => {
    const previous = globalThis.fetch;
    t.after(() => { globalThis.fetch = previous; });
    const sha = 'a'.repeat(40), calls = [];
    globalThis.fetch = async (url, options) => {
        calls.push(url);
        assert.equal(options.credentials, 'omit');
        if (url.includes('/commits/')) {
            assert.equal(options.headers.Accept, 'application/vnd.github.sha');
            return new Response(sha);
        }
        const data = url.includes('/git/trees/') ? { tree: [{ type: 'blob', path: 'modules/demo/addon.json' }, { type: 'blob', path: 'modules/demo/index.js' }] }
                : { id: 'ext.demo', name: 'Demo', client: { entry: 'index.js' } };
        return new Response(JSON.stringify(data));
    };
    const rows = await discoverGitHubModules('https://github.com/owner/demo');
    assert.equal(rows[0].url, `https://raw.githubusercontent.com/owner/demo/${sha}/modules/demo/index.js`);
    assert.deepEqual(rows[0].updateSource, { repository: 'https://github.com/owner/demo', path: 'modules/demo' });
    assert.equal(calls.length, 3);
    assert.ok(!calls.some(url => url.endsWith('/index.js')));
});

test('incomplete GitHub trees and private registry failures produce actionable errors', async t => {
    const previous = globalThis.fetch;
    t.after(() => { globalThis.fetch = previous; });
    globalThis.fetch = async url => new Response(url.includes('/commits/') ? 'b'.repeat(40) : JSON.stringify({ tree: [], truncated: true }));
    await assert.rejects(discoverGitHubModules('https://github.com/owner/demo'), /incomplete/);
    globalThis.fetch = async () => new Response('{}', { status: 404 });
    await assert.rejects(loadModuleCatalog('https://example.com/private.json'), /Private repositories/);
});

test('catalog loader rejects oversized data before it can be parsed', async t => {
    const previous = globalThis.fetch;
    t.after(() => { globalThis.fetch = previous; });
    globalThis.fetch = async () => new Response(' '.repeat(512 * 1024 + 1));
    await assert.rejects(loadModuleCatalog('https://example.com/large.json'), /size limit/);
});

test('catalog review remains inert, retains exact source, and rejects concurrent review', async t => {
    const { CyberdeckWindow } = await import('../src/modules/core/ui/CyberdeckWindow.js');
    const previous = globalThis.fetch;
    t.after(() => { globalThis.fetch = previous; });
    let resolveFetch;
    globalThis.fetch = () => new Promise(resolve => { resolveFetch = resolve; });
    const deck = new CyberdeckWindow({ modules: { get: () => null } }, null);
    let candidate;
    deck._openModuleReviewPopup = value => { candidate = value; };
    const source = `globalThis.__catalogMustNotExecute = true; export const manifest = {id:'ext.demo'}; export default {};`;
    const first = deck._reviewCatalogModule({ id: 'ext.demo', name: 'Demo', url: 'https://example.com/demo.js' });
    await assert.rejects(deck._reviewCatalogModule({ id: 'ext.other', url: 'https://example.com/other.js' }), /current module review/);
    resolveFetch(new Response(source));
    await first;
    assert.equal(globalThis.__catalogMustNotExecute, undefined);
    assert.equal(candidate.moduleId, 'ext.demo');
    assert.equal(candidate.source, source);
    assert.equal(candidate.origin, 'https://example.com/demo.js');
    assert.ok(candidate.integrity.startsWith('sha256-'));
    assert.equal(deck._moduleImportBusy, false);
    deck._moduleHub.destroy();
});

test('mismatched catalog source id and integrity never open review', async t => {
    const { CyberdeckWindow } = await import('../src/modules/core/ui/CyberdeckWindow.js');
    const previous = globalThis.fetch;
    t.after(() => { globalThis.fetch = previous; });
    globalThis.fetch = async () => new Response(`export const manifest={id:'ext.other'};export default {};`);
    const deck = new CyberdeckWindow({ modules: { get: () => null } }, null);
    deck._openModuleReviewPopup = () => assert.fail('unvalidated source reached review');
    await assert.rejects(deck._reviewCatalogModule({ id: 'ext.demo', url: 'https://example.com/demo.js' }), /does not match/);
    await assert.rejects(deck._reviewCatalogModule({ id: 'ext.other', url: 'https://example.com/demo.js', integrity: 'sha256-' + '0'.repeat(64) }), /integrity pin/);
    assert.equal(deck._moduleImportBusy, false);
    assert.equal(deck._moduleReview, null);
    deck._moduleHub.destroy();
});

test('malformed optional fields, credentials and excessive URLs are rejected', () => {
    for (const patch of [{ description: false }, { description: 0 }, { url: null, repository: undefined }, { path: false }, { integrity: null }, { integrity: false }, { repository: ['https://github.com/owner/demo'] }]) {
        assert.throws(() => parseModuleCatalog(index([{ ...entry, ...patch }]), 'fixture'));
    }
    assert.throws(() => catalogURL(['https://example.com/index.json']));
    assert.throws(() => catalogURL('https://example.com/' + 'x'.repeat(2048)));
});

test('GitHub registry folder URL resolves its index at the pinned commit', async t => {
    const previous = globalThis.fetch;
    t.after(() => { globalThis.fetch = previous; });
    const sha = 'c'.repeat(40), calls = [];
    globalThis.fetch = async url => {
        calls.push(url);
        return new Response(url.includes('/commits/') ? sha : JSON.stringify(index([entry])));
    };
    await loadModuleCatalog('https://github.com/owner/demo/tree/main/catalog');
    assert.equal(calls[1], `https://raw.githubusercontent.com/owner/demo/${sha}/catalog/index.json`);
});

test('malformed addon/tree payloads fail closed without fetching executable files', async t => {
    const previous = globalThis.fetch;
    t.after(() => { globalThis.fetch = previous; });
    for (const payload of [null, { tree: [null] }, { tree: [{ type: 'blob', path: 'addon.json' }] }]) {
        const calls = [];
        globalThis.fetch = async url => {
            calls.push(url);
            return new Response(url.includes('/commits/') ? 'd'.repeat(40) : JSON.stringify(url.endsWith('/addon.json') ? null : payload));
        };
        await assert.rejects(discoverGitHubModules('https://github.com/owner/demo'), /incomplete|malformed|must be an object/);
        assert.ok(!calls.some(url => url.endsWith('/index.js')));
    }
});

test('destroying the hub aborts an in-flight catalog read and suppresses notifications', async t => {
    const previous = globalThis.fetch;
    t.after(() => { globalThis.fetch = previous; });
    let capturedSignal;
    globalThis.fetch = async (_, { signal }) => {
        capturedSignal = signal;
        return await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    };
    const hub = new ModuleHubView({ modules: { get: () => null } }, () => {});
    let notifications = 0;
    hub.listeners.add(() => { notifications++; });
    const loading = hub.load('https://example.com/index.json');
    assert.equal(notifications, 1);
    hub.destroy();
    await loading;
    assert.equal(capturedSignal.aborted, true);
    assert.equal(notifications, 1);
    assert.equal(hub.pending.size, 0);
});

test('disposed hub cannot persist new registry changes through stale callbacks', () => {
    let writes = 0;
    const hub = new ModuleHubView({ modules: { get: () => ({ api: { get: () => [], set: () => { writes++; } } }) } }, () => {});
    hub.destroy();
    assert.throws(() => hub.add('https://example.com/index.json'), /closed/);
    assert.throws(() => hub.remove('https://example.com/index.json'), /closed/);
    assert.equal(writes, 0);
});

test('GitHub discovery de-duplicates clicks and notifies the current view after a re-render', async t => {
    const previous = globalThis.fetch;
    t.after(() => { globalThis.fetch = previous; });
    let finishCommit, calls = 0;
    globalThis.fetch = async url => {
        calls++;
        if (url.includes('/commits/')) return await new Promise(resolve => { finishCommit = resolve; });
        return new Response(JSON.stringify(url.includes('/git/trees/') ? { tree: [{ type: 'blob', path: 'addon.json' }] }
            : { id: 'ext.demo', client: { entry: 'index.js' } }));
    };
    const hub = new ModuleHubView({ modules: { get: () => null } }, () => {});
    let oldUpdates = 0, currentUpdates = 0;
    const oldView = () => { oldUpdates++; };
    hub.listeners.add(oldView);
    const discovery = hub.discover('https://github.com/owner/demo');
    await hub.discover('https://github.com/owner/demo');
    assert.equal(calls, 1);
    assert.equal(oldUpdates, 1);
    hub.listeners.delete(oldView);
    hub.listeners.add(() => { currentUpdates++; });
    finishCommit(new Response('e'.repeat(40)));
    await discovery;
    assert.equal(calls, 3);
    assert.equal(currentUpdates, 1);
    assert.equal(hub.discovered[0].id, 'ext.demo');
    assert.equal(hub.pending.has('github'), false);
    hub.destroy();
});

test('source fetch rejects oversized and malformed UTF-8 module bytes', async t => {
    const { fetchCatalogSource } = await import('../src/modules/core/ui/ModuleCatalog.js');
    const previous = globalThis.fetch;
    t.after(() => { globalThis.fetch = previous; });
    globalThis.fetch = async () => new Response(' '.repeat(1024 * 1024 + 1));
    await assert.rejects(fetchCatalogSource({ url: 'https://example.com/large.js' }), /size limit/);
    globalThis.fetch = async () => new Response(new Uint8Array([0xc3, 0x28]));
    await assert.rejects(fetchCatalogSource({ url: 'https://example.com/invalid.js' }), /encoded data|encoding/i);
});

test('Player Stats is a bundled client module with matching package and registry discovery metadata', () => {
    const bundled = BUNDLED_MODULES.find(entry => entry.id === playerStatsManifest.id);
    assert.ok(bundled);
    assert.equal(bundled.url, '/modules/player-stats/index.js');
    assert.equal(bundled.server, undefined);
    const addon = JSON.parse(readFileSync(new URL('../public/modules/player-stats/addon.json', import.meta.url), 'utf8'));
    const registry = JSON.parse(readFileSync(new URL('../docs/module-registry/index.json', import.meta.url), 'utf8'));
    assert.equal(addon.id, playerStatsManifest.id);
    assert.equal(addon.version, playerStatsManifest.version);
    assert.equal(addon.icon, bundled.icon);
    assert.equal(addon.client.entry, 'index.js');
    assert.equal(addon.server, undefined);
    assert.equal(registry.modules.find(entry => entry.id === addon.id)?.path, 'public/modules/player-stats');
    assert.ok(readFileSync(new URL('../public/modules/player-stats/' + addon.client.entry, import.meta.url), 'utf8').includes('export default'));
});
